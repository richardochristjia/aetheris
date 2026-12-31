import { lstat, realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import { setImmediate } from "node:timers/promises";
import { z } from "zod";
import {
  type ActionsRequest,
  type AttachmentRequest,
  attachmentRequest,
  briefingRequest,
  type BriefingRequest,
  cardQuery,
  type CardRecord,
  cardTask,
  type ChangeRequest,
  type ChangesReply,
  type ChangesRequest,
  draftWrite,
  type DraftWrite,
  hideRequest,
  type HideRequest,
  homeAsk,
  closeRequest,
  type CloseRequest,
  controlRequest,
  type ControlRequest,
  isRunning,
  type FindingsSource,
  type NewTask,
  newTask,
  type RenamePrefixRequest,
  renamePrefixRequest,
  type Repository,
  type RepositoryActionPermissionWrite,
  repositoryActionPermissionWrite,
  repositoryBranchWrite,
  type RepositoryBranchWrite,
  repositoryId,
  resumeRequest,
  type ResumeRequest,
  response,
  linkRequest,
  type LinkRequest,
  reviewRequest,
  type Response,
  type ReviewRequest,
  type SettingKey,
  settingKey,
  type SettingWrite,
  settingWrite,
  type TaskDiff,
  type TaskSummary,
} from "../shared/contracts";
import {
  type Answer,
  cardRef,
  type Connection,
  type Offer,
  type SessionEvent,
  type SessionKey,
} from "../shared/session";
import { ActionLog } from "./actions";
import { askFirstMate, askHome } from "./briefing";
import { savedView, workerFailed } from "./cards";
import { Conversation } from "./conversation";
import {
  type SessionAdapter,
  SessionManager,
  SessionError,
  type SessionSpec,
  type WorkflowInvocation,
} from "./session/manager";
import { checkBranch, detectBranch, remotesOf, startPoint, type StartPoint } from "./branches";
import { evidenceBaseline } from "./evidence";
import { displayText } from "./masking";
import { overlapsFor } from "./overlap";
import { folderOf, shortBranch } from "./repositories";
import { WorkflowObserver } from "./workflow";
import { canRecover, reference, type Task, TaskStore } from "./storage";
import {
  assertHasCommits,
  assertRepositoryRoot,
  checkRepository,
  initRepository,
  type Refusal,
  type Preparation,
  brief,
  diffSummary,
  prepareTask,
  hasOriginalWorktree,
  symbolicRef,
  nameBranch,
} from "./worktrees";

/** A start before its base is settled: none means the working branch. */
type StartInput = Omit<Preparation, "base"> & Pick<NewTask, "base">;

function failure(error: unknown) {
  return error instanceof SessionError ? error.message : workerFailed;
}

// The user's answer as its card keeps it.
function said(answer: Answer) {
  if (answer.kind === "question") return answer.text;
  const verdict =
    answer.kind === "permission"
      ? answer.allow
        ? answer.all
          ? "Allowed for this task"
          : "Allowed"
        : "Denied"
      : answer.approve
        ? "Approved"
        : "Declined";
  return answer.message ? `${verdict}: ${answer.message}` : verdict;
}

// A resumed worker never saw its question, so the words travel with it.
function resumedPrompt(cards: CardRecord[], ref: string | undefined, words: string) {
  const card = cards.find((c) => c.ref === ref && c.closedAt === undefined);
  const offer = card?.offer;
  if (!card || offer?.kind !== "question" || !(offer.options || offer.step)) return words;
  const quote = (question: string, answer: string) =>
    `You asked "${question.split("\n")[0].slice(0, 200)}". My answer: ${answer}`;
  // Claude names the questions of one request `<tool use id>-<index>`.
  const request = (id: string) => id.replace(/-\d+$/, "");
  const earlier = cards
    .flatMap((c) => {
      const asked = c.offer;
      return c.closedAt !== undefined &&
        c.answer &&
        c.generation === card.generation &&
        asked?.kind === "question" &&
        asked.step &&
        offer.step &&
        asked.step.total === offer.step.total &&
        asked.step.index < offer.step.index &&
        request(asked.id) === request(offer.id)
        ? [{ index: asked.step.index, line: quote(c.text, c.answer) }]
        : [];
    })
    .sort((a, b) => a.index - b.index)
    .map(({ line }) => line);
  const last = quote(card.text, words);
  // `respond()` takes 8,000 characters at most.
  return [[...earlier, last].join("\n"), last].find((text) => text.length <= 8000) ?? words;
}

/** A folder that cannot be registered: the main process shows the reason in its own box. */
export class RepositoryRefusal extends SessionError {
  readonly canInit: boolean;
  constructor({ reason, canInit }: Refusal) {
    super(reason);
    this.canInit = canInit;
  }
}

const draftName = (id: string | number, brief: string) => JSON.stringify([id, brief.trim()]);

// A stored New task keeps its words under `draft`, a proposal beside its id. Both names hold the
// words: a draft edited after its Start is another task.
const startable = z.union([
  z
    .object({ id: z.string(), draft: z.object({ brief: z.string() }) })
    .transform(({ id, draft }) => draftName(id, draft.brief)),
  z.object({ id: z.int(), brief: z.string() }).transform(({ id, brief }) => draftName(id, brief)),
]);

// Store failures the renderer can act on. worker.ts masks every other error.
const repositoryFailures = new Set([
  "Repository has tasks",
  "Prefix is taken",
  "Unknown repository",
]);

function repositoryAction<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof Error && repositoryFailures.has(error.message))
      throw new SessionError(error.message);
    throw error;
  }
}

export class TaskRunner {
  private readonly store: TaskStore;
  private readonly sessions: SessionManager;
  private readonly asking = new Set<string>();
  private readonly cancelQuestions = new AbortController();
  // One Home ask at a time: a new ask supersedes the old one rather than being refused.
  private homeAsking?: AbortController;
  private readonly retiring = new Map<string, Promise<void>>();
  private readonly current = new Map<string, SessionKey>();
  private readonly conversations = new Map<string, Conversation>();
  private readonly workflows = new Map<string, WorkflowObserver>();
  private readonly issues = new Map<string, string>();
  private readonly actions = new ActionLog();
  private readonly refusals = new Map<string, string>();
  // Starts that came from a draft, by their whole request, and the drafts whose task is stored.
  private readonly starts = new Map<string, Promise<TaskSummary>>();
  private readonly spent = new Set<string>();
  // Two starts at once in one repository share one fetch.
  private readonly fetches = new Map<string, Promise<StartPoint>>();
  // Git that may talk to a remote. A quit waits for it, so none of its processes stay behind.
  private readonly remoteWork = new Set<Promise<unknown>>();
  private connections: Connection[] = [];
  private preparing = 0;
  private readonly preparingFindings = new Set<string>();
  private closing = false;
  // Git is too slow for list(), which runs on every streamed event. The full file list of each
  // task: `list()` and a card's totals carry three files of it.
  private readonly diffs = new Map<string, TaskDiff>();
  // Counts each change of a full list, so an open Changes view reads again.
  private readonly listed = new Map<string, number>();
  private readonly paths = new Map<string, readonly string[]>();
  private readonly reads = new Map<string, Promise<unknown>>();
  private readonly cancelReads = new AbortController();
  // A refresh asked for mid-flight may miss the latest edits, so it reruns once after.
  private readonly dirty = new Set<string>();
  private tick: NodeJS.Timeout | undefined;

  constructor(
    private readonly profile: string,
    private readonly adapters: SessionAdapter[],
    private readonly changed: () => void = () => {},
  ) {
    this.store = new TaskStore(profile);
    this.store.interruptRunning();
    this.store.cards.sweepDrafts();
    this.sessions = new SessionManager(
      adapters,
      (event, spec) => this.receive(event, spec),
      (key, ref) => {
        if (this.current.get(key.taskId)?.sessionId === key.sessionId)
          this.store.update(key.taskId, key.generation, {
            sessionRef: JSON.stringify(ref),
          });
      },
      (key, images) => {
        if (!this.closing && this.current.get(key.taskId)?.sessionId === key.sessionId)
          return this.store.saveAttachments(key.taskId, key.generation, images);
      },
      (key) => {
        if (!this.closing && this.current.get(key.taskId)?.sessionId === key.sessionId)
          return this.store.taskActionPermissionMode(key.taskId, key.generation);
      },
    );
    void this.restoreDiffs();
    void this.restoreBranches();
  }

  // Repositories registered before working branches existed. No network: a start detects the rest.
  private async restoreBranches() {
    for (const repository of this.store.repositories()) {
      if (this.closing) return;
      // A folder that is gone, or no Git, leaves the branch for a later start.
      if (await this.findBranch(repository, false).catch(() => false)) this.changed();
    }
  }

  private async findBranch({ path, branch }: Repository, network: boolean) {
    if (branch !== null) return false;
    const found = await this.tracked(
      detectBranch(path, { network, signal: this.cancelReads.signal }),
    );
    return !this.closing && !!found && this.storeBranch(path, found);
  }

  private async tracked<T>(work: Promise<T>) {
    this.remoteWork.add(work);
    try {
      return await work;
    } finally {
      this.remoteWork.delete(work);
    }
  }

  // Only over an empty value: another detection or the user may have set it meanwhile.
  private storeBranch(path: string, branch: string) {
    const row = this.store.repositories().find((r) => r.path === path);
    if (row?.branch !== null) return false;
    this.store.setRepositoryBranch(row.id, branch);
    return true;
  }

  // One read can take tens of seconds on a large worktree, so never two at once.
  private async restoreDiffs() {
    const open = this.store.cards.open();
    for (const { id, readOnly } of this.store.list()) {
      if (this.closing) return;
      if (!readOnly && open.get(id)?.some((card) => card.kind === "reply"))
        await this.refreshDiff(id);
    }
  }

  // Words or activity after a turn empty the view, which must not close the report. Only a
  // request that just expired may: it was the view's last one.
  private saveCards(taskId: string, requestLeft = false) {
    const conversation = this.conversations.get(taskId);
    const view = conversation?.view();
    if (conversation && view && (requestLeft || view.reply || view.offers.length))
      this.store.cards.sync(taskId, conversation.session.generation, view, conversation.held);
  }

  /** Keeps why a task failed: in memory, and on its card when the run is over. */
  private fault(taskId: string, cause: string) {
    const safe = displayText(cause);
    this.issues.set(taskId, safe);
    const task = this.store.get(taskId);
    if (task?.state === "failed" || task?.state === "interrupted")
      this.store.cards.settle(taskId, task.generation, task.state, safe);
  }

  private receive(event: SessionEvent, spec: SessionSpec) {
    const { data, taskId, generation, backend, sessionId } = event;
    if (data.type === "state" && data.state === "starting") {
      const key = { taskId, generation, backend, sessionId };
      this.current.set(taskId, key);
      const baseline = this.store.baseline(taskId);
      const previous = generation > 1 ? this.store.workflow(taskId) : undefined;
      const conversation = new Conversation(key, spec, baseline, this.changed, (text, answer) =>
        this.store.cards.said(taskId, generation, text, answer),
      );
      if (previous?.phase === "approve-plan" || previous?.phase === "ship-plan")
        conversation.receive({ type: "approve-plan" });
      this.conversations.set(taskId, conversation);
      const task = this.store.get(taskId);
      if (task) {
        this.workflows.set(
          taskId,
          new WorkflowObserver(
            task.worktree,
            task.base,
            baseline,
            (view) => {
              // The store checks the launch generation, including the last read during cleanup.
              this.store.saveWorkflow(taskId, generation, view);
              if (!this.closing) this.changed();
            },
            previous,
          ),
        );
      }
    }
    if (this.current.get(taskId)?.sessionId !== sessionId) return;
    // A closing session keeps its open requests, so the state event can still save them.
    if (data.type === "expired" && data.ended) return;
    const conversation = this.conversations.get(taskId);
    // A worker that ends by itself sends no turn-end: its last words become the report.
    if (data.type === "end" && data.state === "completed") {
      const view = conversation?.view();
      if (view && !view.reply && !view.offers.length) conversation?.receive({ type: "turn-end" });
    }
    this.actions.receive(taskId, spec.worktree ?? "", data);
    conversation?.receive(data);
    this.workflows.get(taskId)?.receive(data);
    if (data.type === "turn-end" && spec.readOnly && !data.stopped) {
      const answer = conversation?.answer();
      // The view's, which keeps the image of a turn that this one only added to.
      const image = conversation?.view().attachments?.[0];
      if (answer || image) this.store.saveAnswer(taskId, generation, answer ?? "", image?.id);
    }
    // Not on text or activity: they stream.
    if (data.type === "offer" || data.type === "expired" || data.type === "turn-end")
      this.saveCards(taskId, data.type === "expired");
    if (data.type !== "state" && !this.closing) this.changed();
    if (data.type === "state") {
      this.store.update(taskId, generation, { state: data.state });
      if (!isRunning(data.state)) {
        // Before the conversation goes, and during a quit too: that ends sessions this way.
        this.saveCards(taskId);
        this.actions.end(taskId);
        // Before the run is settled, so an answer it still holds is older than how it ended.
        this.conversations.get(taskId)?.close();
        this.store.cards.settle(taskId, generation, data.state, this.issues.get(taskId));
        const finalRead = this.workflows.get(taskId)?.close();
        this.workflows.delete(taskId);
        this.current.delete(taskId);
        this.conversations.delete(taskId);
        // Let the final event unwind. Shutdown already asked the adapter to close.
        const nativeClose = this.closing
          ? undefined
          : setImmediate().then(() => this.sessions.close(event));
        const cleanup = Promise.allSettled([nativeClose, finalRead]).then(() => {
          this.retiring.delete(taskId);
        });
        this.retiring.set(taskId, cleanup);
      }
      this.syncTick();
      if (!this.closing) this.changed();
    }
    if (data.type === "end" && data.reason) this.issues.set(taskId, displayText(data.reason));
    // Closing sessions at shutdown ends tasks, and those reads would only delay the quit.
    if (
      !this.closing &&
      (data.type === "turn-end" || (data.type === "state" && !isRunning(data.state)))
    )
      void this.refreshDiff(taskId);
  }

  private async refreshDiff(taskId: string) {
    // Shutdown closes the store.
    if (this.closing) return;
    const task = this.store.get(taskId);
    if (!task) return;
    if (this.reads.has(taskId)) {
      this.dirty.add(taskId);
      return;
    }
    const read = diffSummary(
      task.worktree,
      task.base,
      this.cancelReads.signal,
      task.target ?? undefined,
    );
    this.reads.set(taskId, read);
    try {
      const { paths, merged, ...diff } = await read;
      if (this.closing) return;
      // Once the work is merged it counts as nothing, so the totals from before the merge stay.
      // Uncommitted files beside merged work are shown but not stored, so those totals survive.
      const leftover = merged && diff.git.dirty;
      // The last one reaches a reply card made after the merge, also after a restart.
      const saved =
        merged && !leftover
          ? (this.store.cards.changes(taskId, true) ??
            this.diffs.get(taskId) ??
            this.store.cards.changes(taskId))
          : undefined;
      const kept = saved?.files.length
        ? { ...saved, git: { ...saved.git, dirty: false } }
        : undefined;
      this.remember(taskId, kept ?? diff);
      if (!kept) this.paths.set(taskId, paths);
      // Also when kept: a reply card made after the merge has none yet.
      if (!leftover) this.store.cards.saveDiff(taskId, kept ?? diff);
    } catch {
      return;
    } finally {
      this.reads.delete(taskId);
      // Shutdown closes the store, so a rerun then would throw.
      if (this.dirty.delete(taskId) && !this.closing) void this.refreshDiff(taskId);
    }
    if (!this.closing) this.changed();
  }

  private remember(taskId: string, diff: TaskDiff) {
    const list = (of?: TaskDiff) => JSON.stringify(of && [of.files, of.more]);
    if (list(this.diffs.get(taskId)) !== list(diff))
      this.listed.set(taskId, (this.listed.get(taskId) ?? 0) + 1);
    this.diffs.set(taskId, diff);
  }

  private changesOf(taskId: string) {
    return this.diffs.get(taskId) ?? this.store.cards.changes(taskId);
  }

  /** Every changed file and where the worktree is. */
  async listChanges(input: ChangesRequest): Promise<ChangesReply> {
    const { taskId, opened } = input;
    const task = this.store.get(taskId);
    if (!task) throw new SessionError("This task is no longer available.");
    const ended = task.state === "completed" || task.state === "stopped";
    // Only opening reads Git again: each read ends in `changed()`, so a re-read would loop.
    // Not awaited: on a large worktree it outlasts the request's time limit.
    if (opened && !(ended && !this.store.cards.open().has(taskId))) void this.refreshDiff(taskId);
    const { files = [], more = 0, added = 0, removed = 0 } = this.changesOf(taskId) ?? {};
    const here = await hasOriginalWorktree(this.profile, task);
    return {
      files,
      more,
      added,
      removed,
      worktree: { path: task.worktree, state: here ? "here" : "missing" },
    };
  }

  /** The absolute path of the worktree, or of one file in its list, after every check. */
  async changePath({ taskId, path }: ChangeRequest) {
    const task = this.store.get(taskId);
    if (!task) throw new SessionError("This task is no longer available.");
    const listed =
      path === undefined || this.changesOf(taskId)?.files.some((file) => file.path === path);
    if (!(await hasOriginalWorktree(this.profile, task)))
      throw new SessionError("Original worktree unavailable. Check git worktree list.");
    if (path === undefined) return task.worktree;
    if (!listed) throw new SessionError("This file is not in the task's changes.");
    const file = join(task.worktree, path);
    await lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      throw new SessionError("This file was deleted.");
    });
    const real = await realpath(file).catch(() => {
      throw new SessionError("This link leads nowhere.");
    });
    if (!real.startsWith(task.worktree + sep))
      throw new SessionError("This link leads outside the worktree.");
    return real;
  }

  // A Forge run is often one long turn, so overlaps can't wait for its end.
  private syncTick() {
    const editing = () => this.store.list().filter((t) => !t.readOnly && isRunning(t.state));
    if (!this.closing && editing().length) {
      this.tick ??= setInterval(() => {
        for (const task of editing()) void this.refreshDiff(task.id);
      }, 60000);
      this.tick.unref?.();
    } else {
      clearInterval(this.tick);
      this.tick = undefined;
    }
  }

  briefingModels() {
    return this.sessions.briefingModels();
  }

  async ask(input: BriefingRequest) {
    const request = briefingRequest.parse(input);
    const { taskId, generation } = request;
    const task = this.list().find((t) => t.id === taskId && t.generation === generation);
    if (!task || this.closing) throw new SessionError("This task is no longer current.");
    if (this.asking.has(taskId)) throw new SessionError("First Mate is answering this task.");
    this.asking.add(taskId);
    try {
      const result = await askFirstMate(task, request, this.adapters, this.cancelQuestions.signal);
      if (this.closing || this.store.get(taskId)?.generation !== generation)
        throw new SessionError("This task is no longer current.");
      return result;
    } finally {
      this.asking.delete(taskId);
    }
  }

  async askHome(input: unknown) {
    const request = homeAsk.parse(input);
    if (this.closing) throw new SessionError("Aetheris is shutting down.");
    const repositories = this.store.repositories().map(({ id, name }) => ({ id, name }));
    this.homeAsking?.abort();
    const own = new AbortController();
    this.homeAsking = own;
    try {
      const result = await askHome(
        this.list(),
        repositories,
        request,
        this.adapters,
        AbortSignal.any([this.cancelQuestions.signal, own.signal]),
      );
      if (this.closing) throw new SessionError("Aetheris is shutting down.");
      return result;
    } finally {
      if (this.homeAsking === own) this.homeAsking = undefined;
    }
  }

  async discover() {
    this.connections = await this.sessions.discover();
    return this.connections;
  }

  list(): TaskSummary[] {
    const rows = this.store.list();
    const overlaps = overlapsFor(
      rows.flatMap((task) => {
        const project = this.paths.has(task.id) ? this.store.get(task.id)?.project : undefined;
        return project ? [{ ...task, project }] : [];
      }),
      this.paths,
    );
    const open = this.store.cards.open();
    return rows.map((task) => {
      const shared = overlaps.get(task.id);
      if (shared) task.overlaps = shared;
      const cards = open.get(task.id);
      const issue =
        this.issues.get(task.id) ?? cards?.findLast((card) => card.kind === "end")?.text;
      if (issue) task.issue = issue;
      const refusal = this.refusals.get(task.id);
      if (refusal && refusal !== issue) task.refusal = refusal;
      const diff =
        this.diffs.get(task.id) ?? cards?.findLast((card) => card.kind === "reply")?.diff;
      if (diff) task.diff = brief(diff);
      const changes = this.listed.get(task.id);
      if (changes) task.changes = changes;
      if (cards) task.cards = cards.map(({ ref, kind, hidden, at }) => ({ ref, kind, hidden, at }));
      const actions = this.actions.rev(task.id);
      if (actions) task.actions = actions;
      const conversation = this.conversations.get(task.id)?.view();
      if (conversation) {
        if (conversation.reply && task.workflow?.helpers.some((h) => h.state === "running"))
          conversation.checkSession = false;
        const controls = this.sessions.controls(conversation.session);
        // A review owns the words, but the turn under it can still be stopped.
        conversation.controls =
          controls && conversation.review ? { ...controls, interventions: [] } : controls;
        task.conversation = conversation;
        if (conversation.offers.length || conversation.review) task.state = "awaiting-input";
      } else if (cards) {
        const saved = savedView(cards);
        if (saved) task.saved = saved;
      }
      if (task.readOnly && task.answer?.trim()) {
        const source = this.findings({ taskId: task.id, generation: task.generation });
        if (source) {
          const { repositoryId, base, backend, account, model, provider } = source;
          task.findings = { repositoryId, base, selection: { backend, account, model, provider } };
        }
      }
      return task;
    });
  }

  private findings(source: FindingsSource) {
    const row = this.store.findingsSource(source);
    if (!row) return;
    const view = this.conversations.get(source.taskId)?.view();
    if (
      view
        ? view.reply && !view.offers.length && view.text.trim()
        : ["interrupted", "failed"].includes(row.state)
    )
      return row;
  }

  readAttachment(input: AttachmentRequest) {
    const { taskId, id } = attachmentRequest.parse(input);
    return this.store.attachment(taskId, id);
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

  async control(input: ControlRequest) {
    const request = controlRequest.parse(input);
    const { session, action } = request;
    const conversation = this.conversation(session);
    if (!this.sessions.controls(session)) throw new SessionError("Session controls unavailable.");
    // Answers the lines that were still waiting, for the box they were typed in.
    if (action === "stop") return this.sessions.interrupt(session);
    if (conversation.view().review) throw new SessionError("Finish the current review first.");
    if (request.text.startsWith("/")) throw new SessionError("Reply in plain text.");
    await this.sessions.intervene(session, action, request.text);
    return [];
  }

  respond(input: Response) {
    const { session, answer } = response.parse(input);
    const conversation = this.conversation(session);
    // A reply that returned when a review expired raised no event, so it has no card yet.
    if (conversation.view().text) this.saveCards(session.taskId);
    const text = conversation.take(answer);
    let others: Offer[] = [];
    if (text === undefined) {
      others = this.sessions.answer(session, answer);
      if (answer.kind === "plan" && answer.approve) {
        this.conversations.get(session.taskId)?.receive({ type: "approve-plan" });
        this.workflows.get(session.taskId)?.receive({ type: "approve-plan" });
      }
    } else this.prompt(session, text);
    // After the answer went through: an expired request has already closed its card.
    const words = displayText(said(answer));
    for (const card of [answer, ...others])
      this.store.cards.answer(session.taskId, session.generation, cardRef(card), words);
    this.changed();
  }

  async openReview(input: ReviewRequest) {
    const { session, review } = reviewRequest.parse(input);
    return this.conversation(session).openReview(review);
  }

  /** Only an https link the worker wrote in this task's own reply may be opened. */
  openLink(input: LinkRequest) {
    const { taskId, url } = linkRequest.parse(input);
    if (!url.startsWith("https://")) throw new Error("Only https links open.");
    const live = this.conversations.get(taskId);
    const texts = [
      live?.view().text,
      live?.answer(),
      this.store.list().find((t) => t.id === taskId)?.answer,
      this.store.cards.lastReply(taskId),
    ];
    if (!texts.some((text) => text?.includes(url)))
      throw new Error("This link isn't in the task's report.");
    return url;
  }

  hideCards(input: HideRequest) {
    const { cards, hidden } = hideRequest.parse(input);
    // A card that appeared without an event has no row yet.
    for (const taskId of new Set(cards.map((card) => card.taskId))) this.saveCards(taskId);
    this.store.cards.hide(cards, hidden);
    this.changed();
  }

  listActions({ taskId, since }: ActionsRequest) {
    return this.actions.since(taskId, since);
  }

  listCards(taskId: string) {
    return this.store.cards.all(cardTask.parse(taskId));
  }

  findCards(query: string) {
    return this.store.cards.find(cardQuery.parse(query));
  }

  drafts() {
    return this.store.cards.drafts();
  }

  saveDraft(input: DraftWrite) {
    const { key, value } = draftWrite.parse(input);
    // A window can still show a draft whose task is stored, and would store it again.
    const kept = Array.isArray(value)
      ? value.filter((item) => {
          const draft = startable.safeParse(item);
          return !draft.success || !this.spent.has(draft.data);
        })
      : value;
    const empty = kept === null || (Array.isArray(kept) && kept.length === 0);
    this.store.cards.saveDraft(key, empty ? null : JSON.stringify(kept));
  }

  /** The task is stored: its draft goes, whether or not a window is open to drop it. */
  private spend(draftId: NewTask["draftId"], brief: string) {
    if (draftId === undefined) return;
    this.spent.add(draftName(draftId, brief));
    const key = typeof draftId === "string" ? "entries" : "proposals";
    const value = draftWrite.shape.value.safeParse(this.store.cards.drafts()[key]);
    if (value.success) this.saveDraft({ key, value: value.data });
  }

  private prompt(key: SessionKey, input: string | WorkflowInvocation) {
    // A provider turn can take minutes or pause for an interactive permission.
    const turn =
      typeof input === "string"
        ? this.sessions.prompt(key, input)
        : this.sessions.invokeWorkflow(key, input);
    void turn.catch((error) => {
      if (this.closing || this.store.get(key.taskId)?.generation !== key.generation) return;
      this.fault(key.taskId, failure(error));
      this.changed();
    });
  }

  busy() {
    return (
      this.preparing > 0 ||
      this.retiring.size > 0 ||
      this.store.list().some((task) => isRunning(task.state))
    );
  }

  // Ends a task with or without a live session. The worktree and branch stay.
  async close(input: CloseRequest) {
    const { taskId, generation, outcome } = closeRequest.parse(input);
    const task = this.store.get(taskId);
    // A Continue or start on its way would go on after the close and undo it.
    if (!task || task.generation !== generation || task.state === "starting")
      throw new SessionError("This task changed. Try again.");
    const key = this.current.get(taskId);
    const ended = task.state === "completed" || task.state === "stopped";
    if (!key && ended && !this.store.cards.open().has(taskId))
      throw new SessionError("This task is already closed.");
    // First, or stopping the session would close the cards without the answer.
    this.store.cards.close(taskId, outcome === "done" ? "Closed as done" : "Dropped");
    this.issues.delete(taskId);
    this.refusals.delete(taskId);
    if (key) await this.sessions.stop(key);
    this.store.update(taskId, generation, { state: outcome === "done" ? "completed" : "stopped" });
    this.changed();
  }

  async resume(input: ResumeRequest) {
    const { taskId, generation, text, card } = resumeRequest.parse(input);
    const cleanup = this.retiring.get(taskId);
    if (cleanup) await cleanup;
    if (this.closing) throw new SessionError("Aetheris is shutting down.");
    const task = this.store.get(taskId);
    if (!task || !canRecover(task.state) || task.generation !== generation)
      throw new SessionError("This task is no longer available to resume.");
    const ref = reference(task.sessionRef, task.backend);
    if (!ref) throw new SessionError("Session reference unavailable. Inspect the saved worktree.");
    // Built while the card is still open.
    const prompt = text && resumedPrompt(this.store.cards.all(taskId), card, text);

    // Reserve a fresh generation before asynchronous checkout validation. Neither the
    // caller nor a repeated click can change the worker, worktree or prompt.
    const next = generation + 1;
    this.store.update(taskId, generation, {
      generation: next,
      state: "starting",
    });
    this.issues.delete(taskId);
    this.refusals.delete(taskId);
    this.changed();
    try {
      if (!(await hasOriginalWorktree(this.profile, task)))
        throw new SessionError("Original worktree unavailable. Check git worktree list.");
      if (this.closing) return;
      const { backend, provider, account, model, worktree } = task;
      const baseline = this.store.baseline(taskId);
      if (task.mode === "forge" && !baseline)
        throw new SessionError("Workflow baseline unavailable. Inspect the saved worktree.");
      const workflow =
        task.mode === "forge"
          ? { ...(await this.sessions.preflightWorkflow(backend)), baseline }
          : undefined;
      const delivery = await this.delivery(task);
      if (this.closing) return;
      const key = await this.sessions.resume(
        {
          role: "worker",
          taskId,
          generation: next,
          worktree,
          readOnly: task.readOnly,
          delivery,
          workflow,
          selection: { backend, provider, account, model },
        },
        ref,
      );
      if (this.closing) return;
      const chat = this.conversation(key);
      chat.resume();
      const reply = chat.view().reply;
      // Only now: a refused Continue keeps the card and the words.
      this.store.cards.close(taskId, text && displayText(text), card);
      // Sent: the draft goes, or a window that closed meanwhile would move it to the next reply.
      if (card) this.store.cards.saveDraft(`card:${taskId}:${card}`, null);
      // Continue: the reply becomes the first prompt of the new generation.
      if (prompt && reply)
        this.respond({ session: key, answer: { ...reply, kind: "question", text: prompt } });
      this.changed();
    } catch (error) {
      if (this.closing) return;
      const reason = displayText(failure(error));
      const state = task.state === "failed" ? "failed" : "interrupted";
      this.store.update(taskId, next, { state });
      // An open card keeps its words: the reason shows beside them. Without one it is the cause.
      this.issues.delete(taskId);
      this.refusals.set(taskId, reason);
      this.store.cards.settle(taskId, next, state, reason);
      this.changed();
      throw new SessionError(failure(error));
    }
  }

  repositories(): Repository[] {
    return this.store.repositories();
  }

  // The same root check as `prepareTask`, so a symlinked folder registers the path a task stores.
  async registerRepository(path: string): Promise<Repository> {
    const found = await checkRepository(path);
    if (!("project" in found)) throw new RepositoryRefusal(found);
    const repository = this.store.registerRepository(found.project);
    // Before the remote is asked: a silent one takes 15 seconds, and New task needs the row.
    this.changed();
    // The folder is registered even when its default branch can't be told.
    if (!(await this.findBranch(repository, true).catch(() => false))) return repository;
    this.changed();
    return this.store.repositories().find((r) => r.id === repository.id) ?? repository;
  }

  /** "Start Git Here": only for a folder Git still knows nothing about. */
  async initRepository(path: string) {
    const found = await checkRepository(path);
    let note: string | undefined;
    if (!("project" in found)) {
      if (!found.canInit) throw new RepositoryRefusal(found);
      note = await initRepository(await realpath(path));
    }
    return { repository: await this.registerRepository(path), note };
  }

  /** Null detects the remote's default again. */
  async setRepositoryBranch(input: RepositoryBranchWrite) {
    const { id, branch } = repositoryBranchWrite.parse(input);
    const repository = this.store.repositories().find((r) => r.id === id);
    if (!repository) throw new SessionError("Unknown repository");
    const signal = this.cancelReads.signal;
    const name = await this.tracked(
      branch === null
        ? detectBranch(repository.path, { network: true, signal })
        : checkBranch(repository.path, branch, { signal }),
    );
    // The remote was not reached or names no default: the stored branch stays.
    if (name === null)
      throw new SessionError(
        "Could not find the default branch. Type the branch to use. If you are offline, connect and try again.",
      );
    if (this.closing) return;
    repositoryAction(() => this.store.setRepositoryBranch(id, name));
    this.changed();
  }

  renamePrefix(input: RenamePrefixRequest) {
    const { id, prefix } = renamePrefixRequest.parse(input);
    repositoryAction(() => this.store.renamePrefix(id, prefix));
  }

  setRepositoryActionPermission(input: RepositoryActionPermissionWrite) {
    const { id, mode } = repositoryActionPermissionWrite.parse(input);
    repositoryAction(() => this.store.setRepositoryActionPermission(id, mode));
  }

  removeRepository(id: string) {
    repositoryAction(() => this.store.removeRepository(repositoryId.parse(id)));
  }

  setting(key: SettingKey): unknown {
    const json = this.store.getSetting(settingKey.parse(key));
    return json === undefined ? null : JSON.parse(json);
  }

  setSetting(input: SettingWrite) {
    const { key, value } = settingWrite.parse(input);
    this.store.setSetting(key, JSON.stringify(value));
  }

  /** Not through `setSetting`, which refuses the key: the renderer can't name the app. */
  setEditor(app: string | null) {
    this.store.setSetting("editor", JSON.stringify(app));
  }

  async startTask(input: NewTask) {
    const request = newTask.parse(input);
    if (request.draftId === undefined) return this.begin(request);
    // A window reopened while Git makes the worktree still shows the draft. The same Start then
    // joins the first one; a changed request is another task.
    const name = JSON.stringify(request);
    const start = this.starts.get(name) ?? this.begin(request);
    this.starts.set(name, start);
    try {
      return await start;
    } catch (error) {
      this.starts.delete(name);
      throw error;
    }
  }

  private async begin({ repositoryId: id, source, draftId, ...details }: NewTask) {
    const project = this.store.repositories().find((r) => r.id === id)?.path;
    if (!project) throw new SessionError("Select the repository again.");
    if (!source) return this.start({ ...details, project }, draftId);
    if (this.preparingFindings.has(source.taskId))
      throw new SessionError("A task is already starting from these findings.");
    this.preparingFindings.add(source.taskId);
    try {
      return await this.promote({ ...details, project }, id, source, draftId);
    } finally {
      this.preparingFindings.delete(source.taskId);
    }
  }

  // Checks the selected worker, then returns the Forge workflow when the mode asks for one.
  private async validateWorker(input: Omit<Preparation, "base">) {
    const { backend, provider, model, account } = input;
    if (input.readOnly && (input.mode === "forge" || backend === "antigravity"))
      throw new SessionError("Read-only tasks require an ordinary Pi or Claude worker.");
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

    const currentOption = await this.sessions.workerOption(input);
    if (!currentOption)
      throw new SessionError(
        "Selected worker account or model is no longer available. Refresh connections.",
      );
    if (forge && !currentOption.workflow)
      throw new SessionError(
        "Forge is no longer available for this worker. Choose a Forge worker or switch to Ordinary.",
      );
    return forge ? await this.sessions.preflightWorkflow(backend) : undefined;
  }

  // Read at each launch: the worker may have left the branch it started on.
  private async delivery({ target, readOnly, mode, worktree }: Task) {
    if (!target || readOnly) return;
    const branch = mode === "ordinary" ? await symbolicRef(worktree, "HEAD").catch(() => "") : "";
    return {
      target: shortBranch(target, await remotesOf(worktree).catch(() => [])),
      remote: target.startsWith("refs/remotes/"),
      ...(branch && { branch: shortBranch(branch) }),
    };
  }

  // Opens a fresh worker session for a stored task and sends its first prompt.
  private async launch(task: Task, workflow: Awaited<ReturnType<TaskRunner["validateWorker"]>>) {
    try {
      const baseline = workflow ? await evidenceBaseline(task.worktree) : undefined;
      const delivery = await this.delivery(task);
      if (this.closing) throw new SessionError("Aetheris is shutting down.");
      if (baseline) this.store.saveBaseline(task.id, task.generation, baseline);
      const { backend, provider, account, model } = task;
      // SessionManager checks the live account again before opening the adapter.
      const key = await this.sessions.open({
        role: "worker",
        taskId: task.id,
        generation: task.generation,
        worktree: task.worktree,
        readOnly: task.readOnly,
        delivery,
        workflow: workflow && { ...workflow, baseline },
        selection: { backend, provider, account, model },
      });
      if (!this.closing) {
        this.prompt(key, workflow ? { kind: "forge", brief: task.brief } : task.brief);
      }
    } catch (error) {
      if (!this.closing) {
        this.store.update(task.id, task.generation, { state: "failed" });
        this.fault(task.id, failure(error));
        this.changed();
        await this.retiring.get(task.id);
      }
    }
    if (this.closing) throw new SessionError("Aetheris is shutting down.");
    const launched = this.list().find(({ id }) => id === task.id);
    if (!launched) throw new SessionError("The started task is no longer available.");
    return launched;
  }

  async start(input: StartInput, draftId?: NewTask["draftId"]) {
    this.preparing++;
    try {
      const workflow = await this.validateWorker(input);
      if (this.closing) throw new SessionError("Aetheris is shutting down.");
      const { task, branch } = await this.tracked(this.prepare(input));
      if (this.closing) throw new SessionError("Aetheris is shutting down.");
      this.store.insert(task);
      // Only now does an unregistered repository have a row.
      if (branch) this.storeBranch(task.project, branch);
      this.spend(draftId, task.brief);
      return await this.launch(task, workflow);
    } catch (error) {
      // A quit aborts the fetch, and that must not read as a failed start.
      if (this.closing) throw new SessionError("Aetheris is shutting down.");
      throw error;
    } finally {
      this.preparing--;
    }
  }

  // No base, or the working branch's name, starts from that branch as the remote has it now.
  private async prepare(input: StartInput) {
    const { signal } = this.cancelReads;
    const project = await assertRepositoryRoot(input.project);
    const row = this.store.repositories().find((r) => r.path === project);
    const stored = row?.branch;
    if (input.base && input.base !== stored)
      return {
        task: await prepareTask(this.profile, { ...input, project, base: input.base }, signal),
      };
    const branch = stored ?? (await detectBranch(project, { signal }));
    if (!branch) {
      await assertHasCommits(project);
      throw new SessionError(
        `Set a working branch for ${row?.name ?? folderOf(project)} in Settings → Repositories.`,
      );
    }
    const start = await this.startPoint(project, branch);
    if (this.closing) throw new SessionError("Aetheris is shutting down.");
    const task = await prepareTask(
      this.profile,
      { ...input, project, base: start.ref, start },
      signal,
    );
    return { task, branch };
  }

  private startPoint(project: string, branch: string) {
    const key = JSON.stringify([project, branch]);
    const running = this.fetches.get(key);
    if (running) return running;
    const fetch = startPoint(project, branch, { signal: this.cancelReads.signal }).finally(() =>
      this.fetches.delete(key),
    );
    this.fetches.set(key, fetch);
    return fetch;
  }

  // Turns an answered question task into an editing task in place: same id, key and worktree.
  private async promote(
    input: StartInput,
    repositoryId: string,
    source: FindingsSource,
    draftId: NewTask["draftId"],
  ) {
    const unavailable = () =>
      new SessionError("Findings source is no longer available for this editing task.");
    const available = () => {
      const row = this.findings(source);
      if (input.readOnly || row?.repositoryId !== repositoryId || row.base !== input.base)
        throw unavailable();
    };
    available();
    const task = this.store.get(source.taskId);
    if (!task) throw unavailable();
    this.preparing++;
    try {
      const workflow = await this.validateWorker(input);
      if (!(await hasOriginalWorktree(this.profile, task)))
        throw new SessionError("Original worktree unavailable. Check git worktree list.");
      // Before the question closes, so a failure leaves it and its card as they are.
      if ((input.mode ?? "ordinary") === "ordinary" && !(await symbolicRef(task.worktree, "HEAD")))
        await nameBranch(task.worktree, input.brief);
      if (this.closing) throw new SessionError("Aetheris is shutting down.");
      // The awaits above let the turn change: a follow-up or offer may have arrived.
      available();
      // First, or stopping the session would close the cards without the answer.
      this.store.cards.close(task.id, "Continued as an editing task");
      const key = this.current.get(task.id);
      if (key) await this.sessions.stop(key);
      await this.retiring.get(task.id);
      if (this.closing) throw new SessionError("Aetheris is shutting down.");
      const { brief, backend, provider, account, model } = input;
      let promoted: Task;
      try {
        promoted = this.store.promote(task.id, source.generation, {
          brief,
          mode: input.mode ?? "ordinary",
          backend,
          provider,
          account,
          model,
        });
      } catch (error) {
        throw new SessionError(failure(error));
      }
      this.spend(draftId, brief);
      this.issues.delete(task.id);
      this.refusals.delete(task.id);
      this.changed();
      return await this.launch(promoted, workflow);
    } finally {
      this.preparing--;
    }
  }

  async shutdown() {
    this.closing = true;
    this.syncTick();
    this.cancelQuestions.abort();
    // Quitting must not wait for Git: on a large worktree one read takes tens of seconds.
    this.cancelReads.abort();
    const keys = [...this.current.values()];
    await Promise.allSettled(keys.map((key) => this.sessions.close(key)));
    await Promise.allSettled(this.retiring.values());
    // A stopped read still has its copied index to remove, and a call to a remote its processes to end.
    await Promise.allSettled([...this.reads.values(), ...this.remoteWork]);
    this.store.interruptRunning();
    this.store.close();
  }
}
