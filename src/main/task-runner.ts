import { isRunning, type TaskSummary } from "../shared/contracts";
import type { Connection, SessionEvent, SessionKey } from "../shared/session";
import { type SessionAdapter, SessionManager, SessionError } from "./session/manager";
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
      (event) => this.receive(event),
      (key, ref) => {
        if (this.current.get(key.taskId)?.sessionId === key.sessionId)
          this.store.update(key.taskId, key.generation, { sessionRef: JSON.stringify(ref) });
      },
    );
  }

  private receive(event: SessionEvent) {
    const { data, taskId, generation, backend, sessionId } = event;
    if (data.type === "state" && data.state === "starting")
      this.current.set(taskId, { taskId, generation, backend, sessionId });
    if (this.current.get(taskId)?.sessionId !== sessionId) return;
    if (data.type === "state") {
      this.store.update(taskId, generation, { state: data.state });
      if (!this.closing) this.changed();
      if (!isRunning(data.state)) {
        this.current.delete(taskId);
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
      return issue ? { ...task, issue } : task;
    });
  }

  busy() {
    return this.preparing > 0 || this.store.list().some((task) => isRunning(task.state));
  }

  async start(input: Preparation) {
    const { backend, provider, model, account } = input;
    const connection = this.connections.find((c) => c.backend === backend);
    if (
      !connection?.options.some(
        (o) =>
          o.roles.includes("worker") &&
          o.provider === provider &&
          o.account === account &&
          o.model === model,
      )
    )
      throw new SessionError("Choose an available worker account and model. Refresh connections.");

    this.preparing++;
    try {
      const task = await prepareTask(this.profile, input);
      if (this.closing) throw new SessionError("Aetheris is shutting down.");
      this.store.insert(task);
      try {
        // SessionManager checks the live account again before opening the adapter.
        const key = await this.sessions.open({
          role: "worker",
          taskId: task.id,
          generation: task.generation,
          worktree: task.worktree,
          selection: { backend, provider, account, model },
        });
        if (!this.closing) {
          // A provider turn can take minutes or pause for an interactive permission.
          void this.sessions.prompt(key, task.brief).catch((error) => {
            this.issues.set(task.id, failure(error));
            this.changed();
          });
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
