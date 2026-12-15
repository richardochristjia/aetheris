import {
  isRunning,
  response,
  reviewRequest,
  type Response,
  type ReviewRequest,
  type TaskSummary,
} from "../shared/contracts";
import type { Connection, SessionEvent, SessionKey } from "../shared/session";
import { Conversation } from "./conversation";
import {
  type SessionAdapter,
  SessionManager,
  SessionError,
  type SessionSpec,
} from "./session/manager";
import { evidenceBaseline } from "./evidence";
import { WorkflowObserver } from "./workflow";
import { TaskStore } from "./storage";
import { type Preparation, prepareTask } from "./worktrees";

function failure(error: unknown) {
  return error instanceof SessionError
    ? error.message
    : "Worker failed. Check the provider connection and inspect the worktree.";
}

export class TaskRunner {
  private readonly store: TaskStore;
  private readonly sessions: SessionManager;
  private readonly current = new Map<string, SessionKey>();
  private readonly conversations = new Map<string, Conversation>();
  private readonly workflows = new Map<string, WorkflowObserver>();
  private readonly issues = new Map<string, string>();
  private connections: Connection[] = [];
  private preparing = 0;
  private closing = false;

  constructor(
    private readonly profile: string,
    adapters: SessionAdapter[],
    private readonly changed: () => void = () => {},
  ) {
    this.store = new TaskStore(profile);
    this.sessions = new SessionManager(
      adapters,
      (event, spec) => this.receive(event, spec),
      (key, ref) => {
        if (this.current.get(key.taskId)?.sessionId === key.sessionId)
          this.store.update(key.taskId, key.generation, { sessionRef: JSON.stringify(ref) });
      },
    );
  }

  private receive(event: SessionEvent, spec: SessionSpec) {
    const { data, taskId, generation, backend, sessionId } = event;
    if (data.type === "state" && data.state === "starting") {
      const key = { taskId, generation, backend, sessionId };
      this.current.set(taskId, key);
      const baseline = this.store.baseline(taskId);
      this.conversations.set(taskId, new Conversation(key, spec, baseline, this.changed));
      const task = this.store.get(taskId);
      if (task) {
        this.workflows.set(
          taskId,
          new WorkflowObserver(task.worktree, task.base, baseline, (view) => {
            if (this.current.get(taskId)?.sessionId !== sessionId) return;
            this.store.saveWorkflow(taskId, generation, view);
            if (!this.closing) this.changed();
          }),
        );
      }
    }
    if (this.current.get(taskId)?.sessionId !== sessionId) return;
    this.conversations.get(taskId)?.receive(data);
    this.workflows.get(taskId)?.receive(data);
    if (data.type !== "state" && !this.closing) this.changed();
    if (data.type === "state") {
      this.store.update(taskId, generation, { state: data.state });
      if (!this.closing) this.changed();
      if (!isRunning(data.state)) {
        this.workflows.get(taskId)?.close();
        this.workflows.delete(taskId);
        this.current.delete(taskId);
        this.conversations.get(taskId)?.close();
        this.conversations.delete(taskId);
        // Let the adapter finish emitting its final event before releasing it.
        if (!this.closing) setImmediate(() => void this.sessions.close(event).catch(() => {}));
      }
    }
    if (data.type === "end" && data.reason) this.issues.set(taskId, data.reason);
  }

  async discover() {
    this.connections = await this.sessions.discover();
    return this.connections;
  }

  list(): TaskSummary[] {
    return this.store.list().map((task) => {
      const issue = this.issues.get(task.id);
      if (issue) task.issue = issue;
      const conversation = this.conversations.get(task.id)?.view();
      if (conversation) {
        if (conversation.reply && task.workflow?.helpers.some((h) => h.state === "running"))
          conversation.checkSession = false;
        task.conversation = conversation;
        if (conversation.offers.length || conversation.review) task.state = "awaiting-input";
      }
      return task;
    });
  }

  private conversation(key: SessionKey) {
    const run = this.conversations.get(key.taskId);
    if (
      this.closing ||
      !run ||
      run.session.sessionId !== key.sessionId ||
      run.session.backend !== key.backend ||
      run.session.generation !== key.generation
    )
      throw new SessionError("This conversation is no longer current.");
    return run;
  }

  respond(input: Response) {
    const { session, answer } = response.parse(input);
    const text = this.conversation(session).take(answer);
    if (text === undefined) this.sessions.answer(session, answer);
    if (answer.kind === "plan" && answer.approve) {
      this.conversations.get(session.taskId)?.receive({ type: "approve-plan" });
      this.workflows.get(session.taskId)?.receive({ type: "approve-plan" });
    }
    if (text !== undefined) this.prompt(session, text);
    this.changed();
  }

  async openReview(input: ReviewRequest) {
    const { session, review } = reviewRequest.parse(input);
    return this.conversation(session).openReview(review);
  }

  private prompt(key: SessionKey, text: string) {
    // A provider turn can take minutes or pause for an interactive permission.
    void this.sessions.prompt(key, text).catch((error) => {
      if (
        this.closing ||
        (this.current.get(key.taskId)?.sessionId &&
          this.current.get(key.taskId)?.sessionId !== key.sessionId)
      )
        return;
      this.issues.set(key.taskId, failure(error));
      this.changed();
    });
  }

  busy() {
    return this.preparing > 0 || this.store.list().some((task) => isRunning(task.state));
  }

  async start(input: Preparation) {
    const { backend, provider, model, account } = input;
    const connection = this.connections.find((c) => c.backend === backend);
    const option = connection?.options.find(
      (o) =>
        o.roles.includes("worker") &&
        o.provider === provider &&
        o.account === account &&
        o.model === model,
    );
    if (!option)
      throw new SessionError("Choose an available worker account and model. Refresh connections.");

    const forge = input.mode === "forge";
    if (forge && !option.workflow)
      throw new SessionError(
        connection?.workflowIssue ??
          "Forge is unavailable for this worker. Choose an ordinary session.",
      );

    this.preparing++;
    try {
      const workflow = forge ? await this.sessions.preflightWorkflow(backend) : undefined;
      if (this.closing) throw new SessionError("Aetheris is shutting down.");
      const task = await prepareTask(this.profile, input);
      if (this.closing) throw new SessionError("Aetheris is shutting down.");
      this.store.insert(task);
      try {
        if (workflow) {
          const baseline = await evidenceBaseline(task.worktree);
          if (this.closing) return [];
          this.store.saveBaseline(task.id, task.generation, baseline);
        }
        // SessionManager checks the live account again before opening the adapter.
        const key = await this.sessions.open({
          role: "worker",
          taskId: task.id,
          generation: task.generation,
          worktree: task.worktree,
          workflow,
          selection: { backend, provider, account, model },
        });
        if (!this.closing) {
          this.prompt(key, workflow ? `/${workflow.commands.forge} ${task.brief}` : task.brief);
        }
      } catch (error) {
        if (!this.closing) {
          this.store.update(task.id, task.generation, { state: "failed" });
          this.issues.set(task.id, failure(error));
          this.changed();
        }
      }
      return this.closing ? [] : this.list();
    } finally {
      this.preparing--;
    }
  }

  async shutdown() {
    this.closing = true;
    const keys = [...this.current.values()];
    await Promise.allSettled(keys.map((key) => this.sessions.close(key)));
    this.store.interruptRunning();
    this.store.close();
  }
}
