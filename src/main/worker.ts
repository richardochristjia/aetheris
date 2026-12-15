import type { Response, ReviewRequest, TaskSummary } from "../shared/contracts";
import type { Connection } from "../shared/session";
import { type SessionAdapter, SessionError } from "./session/manager";
import { TaskRunner } from "./task-runner";
import { type Preparation, PreparationError } from "./worktrees";

export type Command =
  | { type: "list" }
  | { type: "respond"; input: Response }
  | { type: "review"; input: ReviewRequest }
  | { type: "busy" }
  | { type: "discover" }
  | { type: "start"; details: Preparation }
  | { type: "shutdown" };
export type Results = {
  list: TaskSummary[];
  respond: undefined;
  review: string;
  busy: boolean;
  discover: Connection[];
  start: TaskSummary[];
  shutdown: undefined;
};
export type Request = { id: number; command: Command };
export type Reply = { id: number; result: Results[keyof Results] } | { id: number; error: string };

export function runWorker(profile: string, adapters: SessionAdapter[]) {
  const runner = new TaskRunner(profile, adapters, () => process.parentPort.postMessage("changed"));

  function handle(command: Command) {
    switch (command.type) {
      case "start":
        return runner.start(command.details);
      case "respond":
        runner.respond(command.input);
        return undefined;
      case "review":
        return runner.openReview(command.input);
      case "list":
        return runner.list();
      case "busy":
        return runner.busy();
      case "discover":
        return runner.discover();
      case "shutdown":
        return runner.shutdown().then(() => undefined);
    }
  }

  process.parentPort.on("message", async ({ data }: { data: Request }) => {
    const { id, command } = data;
    try {
      const result = await handle(command);
      process.parentPort.postMessage({ id, result } satisfies Reply);
    } catch (error) {
      process.parentPort.postMessage({
        id,
        error:
          error instanceof PreparationError || error instanceof SessionError
            ? error.message
            : "Could not access task data. Check storage and inspect git worktree list.",
      } satisfies Reply);
    }
  });
}
