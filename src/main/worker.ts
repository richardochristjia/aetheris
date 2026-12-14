import type { TaskSummary } from "../shared/contracts";
import { TaskStore } from "./storage";
import { type Preparation, PreparationError, prepareTask } from "./worktrees";

export type Command =
  { type: "list" } | { type: "prepare"; details: Preparation } | { type: "shutdown" };
export type Request = { id: number; command: Command };
export type Reply = { id: number; result: TaskSummary[] } | { id: number; error: string };

const profile = process.argv[2];
const store = new TaskStore(profile);
const preparing = new Set<Promise<void>>();

async function handle(command: Command) {
  switch (command.type) {
    case "prepare": {
      const pending = prepareTask(profile, command.details).then((task) => store.insert(task));
      preparing.add(pending);
      try {
        await pending;
        return store.list();
      } finally {
        preparing.delete(pending);
      }
    }
    case "list":
      await Promise.allSettled(preparing);
      return store.list();
    case "shutdown":
      await Promise.allSettled(preparing);
      store.interruptRunning();
      store.close();
      return [];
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
        error instanceof PreparationError
          ? error.message
          : "Could not access task data. Check storage and inspect git worktree list.",
    } satisfies Reply);
  }
});
