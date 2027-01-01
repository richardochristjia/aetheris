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
  type PullRequest,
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
import { parseForgeQuestions } from "../shared/forge-questions";
import {
  type Answer,
  cardKey,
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
import type { PullInput } from "./github";
import {
  type SessionAdapter,
  SessionManager,
  SessionError,
  type SessionSpec,
  type WorkflowInvocation,
} from "./session/manager";
import {
  checkBranch,
  detectBranch,
  remoteOf,
  remotesOf,
  startPoint,
  type StartPoint,
} from "./branches";
import { evidenceBaseline } from "./evidence";
import { displayText } from "./masking";
import { findMerge, mergeRefs, workTip } from "./merge";
import { overlapsFor } from "./overlap";
import { gone, keepReason } from "./removal";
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
  gitWith,
  symbolicRef,
  nameBranch,
} from "./worktrees";

/** A start before its base is settled: none means the working branch. */
type StartInput = Omit<Preparation, "base"> & Pick<NewTask, "base">;

// The test `Conversation` uses for a question, also when markdown or a bracket closes after it.
const asks = (words = "") => /\?[*_`"')\]]*$/.test(words.trim());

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

/** What a runner is given by its process. Empty, it does nothing by itself. */
export interface Host {
  /** How often merges are looked for, also once at launch. */
  mergeEvery?: number;
  /** How long a merged task waits after its last trigger before it closes. */
  closeDelay?: number;
  /** Moves a task's worktree folder to the Trash. Without it no worktree is removed. */
  trash?(taskId: string, path: string): Promise<void>;
  /** The pull request GitHub has for a pushed commit. Without it nothing is asked. */
  pullRequest?(input: PullInput, signal: AbortSignal): Promise<PullRequest | undefined>;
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
  // The last list of each task that was more than files left beside merged work.
  private readonly whole = new Map<string, TaskDiff>();
  // Counts each change of a full list, so an open Changes view reads again.
  private readonly listed = new Map<string, number>();
  private readonly paths = new Map<string, readonly string[]>();
  private readonly reads = new Map<string, Promise<unknown>>();
  private readonly cancelReads = new AbortController();
  // A refresh asked for mid-flight may miss the latest edits, so it reruns once after.
  private readonly dirty = new Set<string>();
  private tick: NodeJS.Timeout | undefined;
  private passes: NodeJS.Timeout | undefined;
  private pass?: Promise<void>;
  // One task's tips are read in turn, or a slow read of an older HEAD would be saved last.
  private readonly tips = new Map<string, Promise<unknown>>();
  // Where each walk of a branch stopped, so the next pass goes on from there.
  private readonly walked = new Map<string, string>();
  // What GitHub said about each task's commit. An ask keeps its answer only while its entry is here.
  private readonly pulls = new Map<string, { tip?: string; pull?: PullRequest }>();
  // Merged tasks that wait to close, and the task the user looks at.
  private readonly closers = new Map<string, NodeJS.Timeout>();
  private viewed: string | null = null;

  constructor(
    private readonly profile: string,
    private readonly adapters: SessionAdapter[],
    private readonly changed: () => void = () => {},
    private readonly host: Host = {},
  ) {
    this.store = new TaskStore(profile);
    this.store.interruptRunning();
    this.store.cards.sweepDrafts();
    // A store that fails here keeps its rows for the next launch.
    void this.tracked(this.finishRemovals()).catch(() => {});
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
    void this.restoreDiffs().then(() => this.watchMerges());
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
    const over = data.type === "turn-end" || (data.type === "state" && !isRunning(data.state));
    // Before anything publishes the turn's end: what was true of its commit may not be now.
    if (over) this.pulls.delete(taskId);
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
    if (!this.closing && over) {
      void this.refreshDiff(taskId);
      // The tip is saved now: after a merge the worker may pull the target over its own commit.
      void this.tracked(this.askPull(taskId)).catch(() => {});
    }
    if (over || (data.type === "helper" && data.state !== "running")) this.restartClose(taskId);
  }

  /**
   * The commit whose merge is looked for, saved first. It throws when that cannot be told: the task
   * may then be neither marked merged nor closed.
   */
  private currentTip(taskId: string) {
    const read = async () => {
      const task = this.store.get(taskId);
      if (this.closing || !task?.target || task.readOnly) return;
      const saved = this.store.delivery(taskId).tip;
      // A worktree that is gone holds nothing newer than the saved tip.
      if (await gone(task.worktree)) return saved;
      const { worktree, base, target } = task;
      const tip = await workTip(worktree, base, target, saved, this.cancelReads.signal);
      if (this.closing) return;
      // A new tip is not merged, so the cards must say so no longer.
      if (tip && this.store.saveTip(taskId, tip)) this.changed();
      return tip ?? saved;
    };
    const next = (this.tips.get(taskId) ?? Promise.resolve()).then(read).then(
      (tip) => {
        this.notePullTip(taskId, tip);
        return tip;
      },
      (error) => {
        this.notePullTip(taskId);
        throw error;
      },
    );
    this.tips.set(
      taskId,
      next.catch(() => {}),
    );
    return this.tracked(next);
  }

  // A pull request of another commit, or of one that cannot be told, is not shown.
  private notePullTip(taskId: string, tip?: string) {
    const entry = this.pulls.get(taskId);
    if (!entry || (tip && entry.tip === tip)) return;
    entry.tip = tip;
    if (!entry.pull) return;
    entry.pull = undefined;
    if (!this.closing) this.changed();
  }

  /** Reads the task's tip and asks GitHub about it. The latest ask wins, also with no answer. */
  private async askPull(taskId: string) {
    const ask = this.host.pullRequest;
    // The old answer stays until the new one, so a pass does not make the pill blink.
    const entry = { ...this.pulls.get(taskId) };
    if (ask) this.pulls.set(taskId, entry);
    const tip = await this.currentTip(taskId);
    if (!ask || !tip || this.closing || this.pulls.get(taskId) !== entry) return;
    let pull: PullRequest | undefined;
    try {
      const input = await this.pullInput(taskId, tip);
      pull = input && (await ask(input, this.cancelReads.signal));
    } catch {
      // GitHub that cannot be asked is no pull request.
    }
    if (this.closing || this.pulls.get(taskId) !== entry || entry.tip !== tip) return;
    if (JSON.stringify(entry.pull) === JSON.stringify(pull)) return;
    entry.pull = pull;
    this.changed();
  }

  // GitHub knows the tip by a remote branch that is exactly at it, never by the target.
  private async pullInput(taskId: string, tip: string) {
    const task = this.store.get(taskId);
    if (!task?.target) return;
    const { project, target } = task;
    const { signal } = this.cancelReads;
    const remote = await remoteOf(project, signal);
    if (!remote) return;
    const prefix = `refs/remotes/${remote}/`;
    const args = ["for-each-ref", "--points-at", tip, "--format=%(refname)", "refs/heads/", prefix];
    const refs = (await gitWith({ signal }, project, ...args)).split("\n");
    const skip = [`${prefix}HEAD`, ...(await mergeRefs(project, target, signal))];
    const names = refs
      .filter((ref) => ref.startsWith(prefix) && !skip.includes(ref))
      .map((ref) => ref.slice(prefix.length));
    // The local branch's name first: another one can hold the same commit.
    const branch = names.find((name) => refs.includes(`refs/heads/${name}`)) ?? names[0];
    return branch ? { project, remote, branch, tip } : undefined;
  }

  private watchMerges() {
    const every = this.host.mergeEvery;
    if (!every || this.closing) return;
    this.passes = setInterval(() => void this.checkMerges(), every);
    this.passes.unref();
    void this.checkMerges();
  }

  /** Looks for the merge of each open editing task. A call during a pass joins it. */
  checkMerges() {
    if (this.closing) return Promise.resolve();
    this.pass ??= this.tracked(this.findMerges()).finally(() => {
      this.pass = undefined;
    });
    return this.pass;
  }

  private async findMerges() {
    const open = this.store.cards.open();
    const found: { id: string; project: string; target: string; tip: string }[] = [];
    // Every tip before the first fetch: a fetch can bring a task's own commit into its target,
    // where a tip that was never saved reads as no work at all.
    for (const { id } of this.store.list()) {
      if (!open.has(id) && !this.current.has(id)) continue;
      const tip = await this.currentTip(id).catch(() => undefined);
      if (this.closing) return;
      const task = this.store.get(id);
      if (tip && task?.target) found.push({ id, project: task.project, target: task.target, tip });
    }
    const { signal } = this.cancelReads;
    const fetched = new Set<string>();
    for (const { id, project, target, tip } of found) {
      try {
        if (this.store.delivery(id).mergedAt === undefined) {
          const refs = await mergeRefs(project, target, signal);
          await this.fetchTargets(project, tip, refs, fetched);
          const merged = await findMerge(project, tip, refs, this.walked, signal);
          if (this.closing) return;
          if (merged && this.store.saveMerged(id, tip)) this.changed();
        }
        // Also at each later pass: a close that did not happen is tried again.
        if (this.store.delivery(id).mergedAt !== undefined) this.armClose(id);
      } catch {
        // A repository that Git cannot read does not stop the pass.
        if (this.closing) return;
      }
    }
    // After the merges, all at once: a slow answer delays none of them.
    if (this.host.pullRequest)
      await Promise.all(found.map(({ id }) => this.askPull(id).catch(() => {})));
  }

  // Only for pushed work: a commit that never left this Mac cannot be merged on a host.
  private async fetchTargets(project: string, tip: string, refs: string[], fetched: Set<string>) {
    const { signal } = this.cancelReads;
    const tracked = refs.filter((ref) => ref.startsWith("refs/remotes/"));
    const holds = ["for-each-ref", "--contains", tip, "--count=1", "refs/remotes/"];
    if (!tracked.length || !(await gitWith({ signal }, project, ...holds))) return;
    const remotes = await remotesOf(project, signal);
    const usual = await remoteOf(project, signal);
    for (const ref of tracked) {
      const remote = remotes.find((name) => ref.startsWith(`refs/remotes/${name}/`));
      const key = JSON.stringify([project, ref]);
      if (!remote || fetched.has(key) || this.closing) continue;
      fetched.add(key);
      // An unreachable remote is no error: the merge is looked for in what was fetched before.
      await this.startPoint(
        project,
        shortBranch(ref, [remote]),
        // As a start names it, so the two share one fetch.
        remote === usual ? undefined : remote,
      ).catch(() => {});
    }
  }

  // A pass finds a merged task still open. It puts off no try that is already on its way.
  private armClose(taskId: string) {
    if (!this.closers.has(taskId)) this.restartClose(taskId);
  }

  // Each sign of life starts the wait over: the window saves words a moment after a turn ends.
  private restartClose(taskId: string) {
    clearTimeout(this.closers.get(taskId));
    this.closers.delete(taskId);
    if (this.closing || this.store.delivery(taskId).mergedAt === undefined) return;
    const wait = setTimeout(() => {
      this.closers.delete(taskId);
      // What cannot be read closes nothing; the next pass tries again.
      void this.tracked(this.tryClose(taskId)).catch(() => {});
    }, this.host.closeDelay ?? 5000);
    this.closers.set(taskId, wait.unref());
  }

  /** The task whose card or record the user looks at: it stays open until they leave it. */
  viewTask(taskId: string | null) {
    const left = this.viewed;
    if (left === taskId) return;
    this.viewed = taskId;
    for (const id of [left, taskId]) if (id) this.restartClose(id);
  }

  // No session, a final state and no open card.
  private ended({ id, state }: { id: string; state: Task["state"] }) {
    return (
      !this.current.has(id) &&
      (state === "completed" || state === "stopped") &&
      !this.store.cards.open().has(id)
    );
  }

  /** The task to close: its work is merged and nothing in it goes on or waits for the user. */
  private closable(taskId: string) {
    // A Continue waits for a retiring session before its task reads as starting.
    if (this.viewed === taskId || this.retiring.has(taskId)) return;
    if (this.store.delivery(taskId).mergedAt === undefined) return;
    const task = this.list().find(({ id }) => id === taskId);
    // A failed task's card stays until the user continues or ends it.
    if (!task || task.state === "starting" || task.state === "failed" || this.ended(task)) return;
    const key = this.current.get(taskId);
    if (key && this.sessions.busy(key)) return;
    // A helper's own helper can outlive the turn that was held for its parent.
    if (task.workflow?.helpers.some((h) => h.state === "running")) return;
    const live = task.conversation;
    const view = live ?? task.saved;
    // A live session without a reply has something else open: a review, or words outside a turn.
    if (view?.offers.length || (live && !live.reply) || asks(view?.text)) return;
    // Numbered questions with lettered options are open too, whatever the reply ends in.
    if (view && parseForgeQuestions(view.text)) return;
    // Any card's: words can sit on a card that closed until a window moves them.
    const typed = cardKey(taskId, "");
    if (Object.keys(this.store.cards.drafts()).some((key) => key.startsWith(typed))) return;
    return this.store.get(taskId);
  }

  private async tryClose(taskId: string) {
    const merged = this.closable(taskId);
    if (!merged) return;
    // A remote's name can hold a slash.
    const remotes = await remotesOf(merged.project, this.cancelReads.signal).catch(() => []);
    if (this.closing) return;
    // A commit made since the last pass is not merged: this read, the last one, saves it.
    await this.currentTip(taskId);
    // A trigger that came during the reads starts the wait over.
    if (this.closing || this.closers.has(taskId)) return;
    // Again, with no await from here to the closed cards.
    const task = this.closable(taskId);
    if (!task?.target) return;
    await this.finish(task, "completed", `Merged into ${shortBranch(task.target, remotes)}`);
    // Only here: Close and Drop promise that the worktree is kept.
    await this.removeWorktree(task.id, true);
  }

  /**
   * Moves an ended task's worktree to the Trash. Answers why it stayed, or nothing once it is gone.
   * `automatic` is the removal after a merge, which also writes that reason on the task.
   */
  removeWorktree(taskId: string, automatic = false) {
    // A quit waits for it, so a folder is never left half way.
    return this.tracked(this.moveToTrash(taskId, automatic));
  }

  /** An ended task whose worktree nothing has moved or is moving. */
  private removable(taskId: string) {
    if (this.closing || this.retiring.has(taskId)) return;
    const task = this.store.get(taskId);
    if (!task || this.store.delivery(taskId).worktreeState || !this.ended(task)) return;
    return task;
  }

  /** Why the worktree must stay. It only reads. */
  private whyKept(task: Task, automatic: boolean) {
    const repositories = this.store.repositories().map(({ path }) => path);
    const rules = { ...this.store.delivery(task.id), automatic, repositories };
    return keepReason(this.profile, task, rules, this.cancelReads.signal);
  }

  private async moveToTrash(taskId: string, automatic: boolean): Promise<string | undefined> {
    const changed = "This task changed. Try again.";
    const { trash } = this.host;
    if (!trash) return "Aetheris cannot reach the Trash.";
    const generation = this.store.get(taskId)?.generation;
    // The session, then its last tip, which can clear the merge, then the reads of its files.
    await this.retiring.get(taskId);
    await this.tips.get(taskId);
    while (this.reads.has(taskId)) await this.reads.get(taskId)?.catch(() => {});
    const task = this.removable(taskId);
    if (!task || task.generation !== generation) return changed;
    // A folder the user removed did not stay.
    if (automatic && (await gone(task.worktree))) return;
    let reason = await this.whyKept(task, automatic);
    // A quit fails every read, so that answer says nothing about the worktree.
    if (this.closing) throw new SessionError("Aetheris is shutting down.");
    // Again, with no await from here to the write: a Continue may have taken the task.
    if (this.removable(taskId)?.generation !== generation) return changed;
    // A newer commit saved during the check is not merged.
    if (automatic && this.store.delivery(taskId).mergedAt === undefined)
      reason ??= "It has commits that are not pushed.";
    if (reason) {
      if (automatic) this.saveKept(taskId, reason);
      return reason;
    }
    this.store.saveRemoval(taskId, "removing");
    this.changed();
    const answer = await trash(taskId, task.worktree).then(
      () => "The folder is still there.",
      (error: Error) => error.message,
    );
    // The folder itself says what happened, whatever the Trash answered.
    if (await this.settleRemoval(task)) return;
    const refused = `The Trash did not take it: ${displayText(answer)}`;
    if (automatic) this.saveKept(taskId, refused);
    return refused;
  }

  private saveKept(taskId: string, reason: string) {
    this.store.saveRemoval(taskId, null, reason);
    this.changed();
  }

  // `git worktree remove` on a folder that is still there would delete its ignored files for good.
  private async settleRemoval({ id, project, worktree }: Task) {
    const moved = await gone(worktree);
    // Without the signal of the reads: a quit must not leave the registration behind.
    if (moved) await gitWith({}, project, "worktree", "remove", worktree).catch(() => {});
    this.store.saveRemoval(id, moved ? "removed" : null);
    this.changed();
    return moved;
  }

  // A removal that a quit or a crash cut off.
  private async finishRemovals() {
    for (const id of this.store.removing()) {
      const task = this.store.get(id);
      // A folder that cannot be looked at keeps its row for the next launch.
      if (task) await this.settleRemoval(task).catch(() => {});
    }
  }

  // Closes the cards, ends the session and stores the state. All is written before the first await:
  // no reply slips in while the session stops, and a quit then finds the task ended.
  private async finish({ id, generation }: Task, state: "completed" | "stopped", answer: string) {
    const key = this.current.get(id);
    // First, or stopping the session would close the cards without the answer.
    this.store.cards.close(id, answer);
    this.issues.delete(id);
    this.refusals.delete(id);
    const stopped = key && this.sessions.stop(key);
    this.store.update(id, generation, { state });
    this.changed();
    await stopped;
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
      // A merged task that closed keeps the totals it closed with.
      const ended = this.store.get(taskId);
      if (
        this.diffs.has(taskId) &&
        this.store.delivery(taskId).mergedAt !== undefined &&
        ended &&
        this.ended(ended)
      )
        return;
      // Once the work is merged it counts as nothing, so the totals from before the merge stay.
      // Uncommitted files beside merged work are shown but not stored, so those totals survive.
      const leftover = merged && diff.git.dirty;
      // The last one reaches a reply card made after the merge, also after a restart.
      const saved =
        merged && !leftover
          ? (this.store.cards.changes(taskId, true) ??
            this.whole.get(taskId) ??
            this.store.cards.changes(taskId))
          : undefined;
      const kept = saved?.files.length
        ? { ...saved, git: { ...saved.git, dirty: false } }
        : undefined;
      this.remember(taskId, kept ?? diff);
      if (!kept) this.paths.set(taskId, paths);
      // Also when kept: a reply card made after the merge has none yet.
      if (!leftover) {
        this.whole.set(taskId, kept ?? diff);
        this.store.cards.saveDiff(taskId, kept ?? diff);
      }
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
    return { files, more, added, removed, worktree: await this.worktreeOf(task) };
  }

  private async worktreeOf(task: Task): Promise<ChangesReply["worktree"]> {
    const { id, worktree: path, readOnly } = task;
    if (this.store.delivery(id).worktreeState === "removed")
      return { path, state: "removed", removable: false };
    if (!(await hasOriginalWorktree(this.profile, task)))
      return { path, state: "missing", removable: false };
    const here = { path, state: "here" as const };
    if (!this.removable(id)) return { ...here, removable: false };
    const why = await this.whyKept(task, false);
    if (why) return { ...here, removable: false, why };
    const branch = !readOnly && (await symbolicRef(path, "HEAD", this.cancelReads.signal));
    return { ...here, removable: true, ...(branch && { branch: true }) };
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
      const pull = this.pulls.get(task.id)?.pull;
      if (pull) task.pull = pull;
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

  /** Only an https link the worker wrote in this task's own reply, or GitHub's, may be opened. */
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
    const reported = url === this.pulls.get(taskId)?.pull?.url;
    if (!reported && !texts.some((text) => text?.includes(url)))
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
    // Words typed on a card, or dropped from it.
    if (key.startsWith("card:")) this.restartClose(key.split(":")[1]);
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
    if (this.ended(task)) throw new SessionError("This task is already closed.");
    await (outcome === "done"
      ? this.finish(task, "completed", "Closed as done")
      : this.finish(task, "stopped", "Dropped"));
  }

  async resume(input: ResumeRequest) {
    const { taskId, generation, text, card } = resumeRequest.parse(input);
    const cleanup = this.retiring.get(taskId);
    if (cleanup) await cleanup;
    if (this.closing) throw new SessionError("Aetheris is shutting down.");
    const task = this.store.get(taskId);
    if (!task || !canRecover(task.state) || task.generation !== generation)
      throw new SessionError("This task is no longer available to resume.");
    // Before the generation is reserved: no await lets a removal slip in between.
    if (this.store.delivery(taskId).worktreeState)
      throw new SessionError("This task's worktree was removed.");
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
    // Why it stayed was about the task as it ended.
    this.store.saveRemoval(taskId, null);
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
      if (card) this.store.cards.saveDraft(cardKey(taskId, card), null);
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
    } finally {
      // The user is back at a merged task: a wait or a try from before must not close it.
      this.restartClose(taskId);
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

  private startPoint(project: string, branch: string, remote?: string) {
    const key = JSON.stringify([project, branch, remote]);
    const running = this.fetches.get(key);
    if (running) return running;
    const { signal } = this.cancelReads;
    const fetch = startPoint(project, branch, { signal, remote }).finally(() =>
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
    clearInterval(this.passes);
    for (const wait of this.closers.values()) clearTimeout(wait);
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
