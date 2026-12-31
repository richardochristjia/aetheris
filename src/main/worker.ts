import type {
  ActionsReply,
  ActionsRequest,
  AttachmentRequest,
  Briefing,
  BriefingRequest,
  HomeAsk,
  HomeReply,
  BriefingModel,
  CardMatch,
  ChangeRequest,
  ChangesReply,
  ChangesRequest,
  CardRecord,
  CloseRequest,
  ControlRequest,
  DraftWrite,
  HideRequest,
  ResumeRequest,
  RenamePrefixRequest,
  Repository,
  RepositoryActionPermissionWrite,
  RepositoryBranchWrite,
  Response,
  LinkRequest,
  ReviewRequest,
  SettingKey,
  SettingWrite,
  NewTask,
  TaskSummary,
} from "../shared/contracts";
import type { Connection } from "../shared/session";
import { waiting } from "../shared/waiting";
import { type SessionAdapter, SessionError } from "./session/manager";
import { type Host, RepositoryRefusal, TaskRunner } from "./task-runner";
import { PreparationError, type Refusal } from "./worktrees";

export type Command =
  | { type: "briefing-models" }
  | { type: "ask"; input: BriefingRequest }
  | { type: "home-ask"; input: HomeAsk }
  | { type: "list" }
  | { type: "read-attachment"; input: AttachmentRequest }
  | { type: "resume"; input: ResumeRequest }
  | { type: "close"; input: CloseRequest }
  | { type: "view-task"; taskId: string | null }
  | { type: "control"; input: ControlRequest }
  | { type: "respond"; input: Response }
  | { type: "review"; input: ReviewRequest }
  | { type: "open-link"; input: LinkRequest }
  | { type: "hide-cards"; input: HideRequest }
  | { type: "list-cards"; taskId: string }
  | { type: "list-actions"; input: ActionsRequest }
  | { type: "list-changes"; input: ChangesRequest }
  | { type: "change-path"; input: ChangeRequest }
  | { type: "remove-worktree"; taskId: string }
  | { type: "set-editor"; app: string | null }
  | { type: "trashed"; taskId: string; error?: string }
  | { type: "find-cards"; query: string }
  | { type: "get-drafts" }
  | { type: "save-draft"; input: DraftWrite }
  | { type: "busy" }
  | { type: "discover" }
  | { type: "start"; details: NewTask }
  | { type: "repositories" }
  | { type: "register-repository"; path: string }
  | { type: "init-repository"; path: string }
  | { type: "set-repository-branch"; input: RepositoryBranchWrite }
  | { type: "rename-prefix"; input: RenamePrefixRequest }
  | { type: "set-repository-action-permission"; input: RepositoryActionPermissionWrite }
  | { type: "remove-repository"; id: string }
  | { type: "get-setting"; key: SettingKey }
  | { type: "set-setting"; input: SettingWrite }
  | { type: "shutdown" };
export type Results = {
  "briefing-models": BriefingModel[];
  ask: Briefing;
  "home-ask": HomeReply;
  list: TaskSummary[];
  "read-attachment": Uint8Array | null;
  resume: undefined;
  close: undefined;
  "view-task": undefined;
  control: string[];
  respond: undefined;
  review: string;
  "open-link": string;
  "hide-cards": undefined;
  "list-cards": CardRecord[];
  "list-actions": ActionsReply;
  "list-changes": ChangesReply;
  "change-path": string;
  "remove-worktree": string | undefined;
  "set-editor": undefined;
  trashed: undefined;
  "find-cards": CardMatch[];
  "get-drafts": Record<string, unknown>;
  "save-draft": undefined;
  busy: boolean;
  discover: Connection[];
  start: TaskSummary;
  repositories: Repository[];
  "register-repository": { repository: Repository } | { refusal: Refusal };
  "init-repository": { repository: Repository; note?: string } | { refusal: Refusal };
  "set-repository-branch": undefined;
  "rename-prefix": undefined;
  "set-repository-action-permission": undefined;
  "remove-repository": undefined;
  "get-setting": unknown;
  "set-setting": undefined;
  shutdown: undefined;
};
export type Request = { id: number; command: Command };
export type Reply = { id: number; result: Results[keyof Results] } | { id: number; error: string };
/** What the worker asks main to do, which answers with a `trashed` command. */
export type TrashRequest = { trash: { id: string; path: string } };

// A refused folder is an answer: the main process shows its own box for it.
function refused(error: unknown) {
  if (!(error instanceof RepositoryRefusal)) throw error;
  return { refusal: { reason: error.message, canInit: error.canInit } };
}

export function runWorker(profile: string, adapters: SessionAdapter[], options?: Host) {
  let timer: NodeJS.Timeout | undefined;
  let sent: string | undefined;
  let stopped = false;
  // list() is too heavy for each streamed word: one look per 200 ms at most.
  function look() {
    if (!stopped) timer ??= setTimeout(sendWaiting, 200);
  }
  // The first set is always sent, even empty: the main process takes it as what already waited.
  function sendWaiting() {
    timer = undefined;
    try {
      const next = waiting(runner.list());
      const json = JSON.stringify(next);
      if (json === sent) return;
      sent = json;
      process.parentPort.postMessage({ waiting: next });
    } catch {
      // The count keeps its last value until the next change.
    }
  }
  const changed = () => {
    process.parentPort.postMessage("changed");
    look();
  };
  // Only main can move a folder to the Trash.
  const trashing = new Map<string, (error?: string) => void>();
  const trash = (id: string, path: string) =>
    new Promise<void>((resolve, reject) => {
      trashing.set(id, (error) => (error === undefined ? resolve() : reject(new Error(error))));
      process.parentPort.postMessage({ trash: { id, path } } satisfies TrashRequest);
    });
  const runner = new TaskRunner(profile, adapters, changed, { ...options, trash });
  look();

  function handle(command: Command) {
    switch (command.type) {
      case "briefing-models":
        return runner.briefingModels();
      case "ask":
        return runner.ask(command.input);
      case "home-ask":
        return runner.askHome(command.input);
      case "start":
        return runner.startTask(command.details);
      case "repositories":
        return runner.repositories();
      case "register-repository":
        return runner
          .registerRepository(command.path)
          .then((repository) => ({ repository }), refused);
      case "init-repository":
        return runner.initRepository(command.path).catch(refused);
      case "set-repository-branch":
        return runner.setRepositoryBranch(command.input);
      case "rename-prefix":
        return runner.renamePrefix(command.input);
      case "set-repository-action-permission":
        return runner.setRepositoryActionPermission(command.input);
      case "remove-repository":
        return runner.removeRepository(command.id);
      case "get-setting":
        return runner.setting(command.key);
      case "set-setting":
        return runner.setSetting(command.input);
      case "resume":
        return runner.resume(command.input).then(() => undefined);
      case "close":
        return runner.close(command.input);
      case "view-task":
        return runner.viewTask(command.taskId);
      case "control":
        return runner.control(command.input);
      case "respond":
        runner.respond(command.input);
        return undefined;
      case "review":
        return runner.openReview(command.input);
      case "open-link":
        return runner.openLink(command.input);
      case "hide-cards":
        return runner.hideCards(command.input);
      case "list-cards":
        return runner.listCards(command.taskId);
      case "list-actions":
        return runner.listActions(command.input);
      case "list-changes":
        return runner.listChanges(command.input);
      case "change-path":
        return runner.changePath(command.input);
      case "remove-worktree":
        return runner.removeWorktree(command.taskId);
      case "set-editor":
        return runner.setEditor(command.app);
      case "trashed":
        trashing.get(command.taskId)?.(command.error);
        trashing.delete(command.taskId);
        return undefined;
      case "find-cards":
        return runner.findCards(command.query);
      case "get-drafts":
        return runner.drafts();
      case "save-draft":
        return runner.saveDraft(command.input);
      case "list":
        return runner.list();
      case "read-attachment":
        return runner.readAttachment(command.input);
      case "busy":
        return runner.busy();
      case "discover":
        return runner.discover();
      case "shutdown":
        // Before the runner closes the store.
        stopped = true;
        clearTimeout(timer);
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
