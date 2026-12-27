import { useEffect, useState } from "react";
import { type Repository, taskBriefLimit } from "../../shared/contracts";
import type { Connection } from "../../shared/session";
import type { NewTaskDraft } from "./model";
import { errorText } from "../task-labels";
import { Avatar } from "./Avatar";
import { CardFooter, CardFrame } from "./CardFrame";
import {
  briefTitle,
  CREW_NAMES,
  chooseWorker,
  forgeUnavailable,
  forgeWorkerPreference,
  initialWorkerSelection,
  nextCrew,
  nextKey,
  type Proposal,
  readWorkerPreference,
  tooLong,
  unavailableWorkerPreference,
  unreadableWorkerPreference,
  type WorkerPreference,
} from "./model";
import { WorkflowPicker } from "./WorkflowPicker";

/** Xenon's proposal card. Nothing starts until Start: the text is the user's to edit first. */
export function ProposalCard({
  proposal,
  repository,
  taskCount,
  rev,
  onChange,
  onStarted,
  onMore,
  onDecline,
}: {
  proposal: Proposal;
  repository: Repository;
  /** Independent tasks are the only ones counted in rotation. */
  taskCount: number;
  rev: number;
  /** Home keeps the edits, so they survive paging and the window. */
  onChange: (change: Partial<Pick<Proposal, "brief" | "mode">>) => void;
  onStarted: () => void;
  onMore: (draft: NewTaskDraft) => void;
  onDecline: () => void;
}) {
  const { brief: text, mode } = proposal;
  const [workers, setWorkers] = useState<{
    rev: number;
    connections?: Connection[];
    preference: WorkerPreference;
  }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const crew = nextCrew(taskCount);
  const brief = text.trim();
  const over = brief.length - taskBriefLimit;
  const resolved = workers?.rev === rev ? workers : undefined;
  const connections = resolved?.connections;
  const selection =
    resolved && initialWorkerSelection(connections ?? [], resolved.preference, undefined, mode);
  const worker = connections && selection && chooseWorker(connections, mode, selection);
  const unavailable =
    connections && !chooseWorker(connections, "forge") ? forgeUnavailable(connections) : undefined;
  const status = !resolved
    ? "Checking workers…"
    : !connections
      ? "Could not check connections. Refresh in More options."
      : resolved.preference === "unreadable"
        ? unreadableWorkerPreference
        : worker
          ? worker.option.label
          : selection
            ? chooseWorker(connections, "ordinary", selection)
              ? forgeWorkerPreference
              : unavailableWorkerPreference
            : "No compatible worker selected";

  useEffect(() => {
    let current = true;
    void Promise.all([
      window.aetheris.discover().catch(() => undefined),
      readWorkerPreference(),
    ]).then(([connections, preference]) => {
      if (current) setWorkers({ rev, connections, preference });
    });
    return () => {
      current = false;
    };
  }, [rev]);

  async function start() {
    if (busy || !brief || over > 0 || !worker) return;
    setBusy(true);
    setError(undefined);
    try {
      const { backend, provider, model, account } = worker.option;
      await window.aetheris.startTask({
        draftId: proposal.id,
        repositoryId: proposal.repositoryId,
        mode: worker.mode,
        brief,
        backend,
        provider,
        model,
        account,
      });
      onStarted();
    } catch (reason) {
      setError(errorText(reason, "Could not start the task. Try More options."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <article className="hm-card" aria-busy={busy} aria-label="Proposal from Xenon">
      <form
        className="hm-frame-form"
        onSubmit={(event) => {
          event.preventDefault();
          void start();
        }}
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
            event.preventDefault();
            event.currentTarget.requestSubmit();
          }
        }}
      >
        <CardFrame
          header={
            <>
              <div className="hm-card-head">
                <b>{repository.prefix}</b> · first mate · <span className="hm-amber">decision</span>
              </div>
              <h2 className="hm-card-title">
                Start {nextKey(repository)}: {briefTitle(text)}?
              </h2>
            </>
          }
          footer={
            <CardFooter
              feedback={error && <p role="alert">{error}</p>}
              leading={
                <button
                  type="button"
                  className="hm-cbtn hm-cbtn-danger"
                  disabled={busy}
                  onClick={onDecline}
                >
                  Decline
                </button>
              }
            >
              <button
                type="button"
                className="hm-cbtn"
                disabled={busy}
                onClick={() =>
                  onMore({
                    repositoryId: proposal.repositoryId,
                    brief: text,
                    mode,
                    selection,
                    workerPreference: resolved?.preference,
                  })
                }
              >
                More options
              </button>
              <button
                type="submit"
                className="hm-cbtn hm-cbtn-primary"
                aria-keyshortcuts="Meta+Enter"
                disabled={busy || !brief || over > 0 || !worker}
              >
                {busy ? "Starting…" : "Start"}
                <span className="hm-kbd" aria-hidden="true">
                  ⌘↵
                </span>
              </button>
            </CardFooter>
          }
        >
          {/* biome-ignore lint/a11y/noNoninteractiveTabindex: a long question scrolls, so keys must reach it */}
          <p className="hm-card-ask" tabIndex={0}>
            You asked: “{proposal.question}”
          </p>
          <label className="hm-card-field fx">
            Proposed work
            <textarea
              rows={4}
              required
              value={text}
              disabled={busy}
              onChange={(event) => onChange({ brief: event.target.value })}
            />
          </label>
          <WorkflowPicker
            mode={mode}
            onChange={(mode) => onChange({ mode })}
            unavailable={unavailable}
            disabled={busy || !connections}
          />
          <p className="hm-card-crew">
            <Avatar agent={crew} size={18} />
            <span>
              {CREW_NAMES[crew]} takes it ·{" "}
              <span role="status">
                {over > 0 ? tooLong(over) : worker && !brief ? "Write a brief." : status}
              </span>
            </span>
          </p>
          <p className="hm-card-crew">
            {repository.branch
              ? `Starts from and delivers to ${repository.branch}`
              : "Starts from the default branch"}
          </p>
        </CardFrame>
      </form>
    </article>
  );
}
