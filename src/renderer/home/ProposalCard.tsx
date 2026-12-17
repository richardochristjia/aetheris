import { useState } from "react";
import type { Repository } from "../../shared/contracts";
import type { NewTaskDraft } from "./model";
import { errorText } from "../task-labels";
import { Avatar } from "./Avatar";
import { CardFooter, CardFrame } from "./CardFrame";
import { briefTitle, CREW_NAMES, chooseWorker, nextCrew, nextKey, type Proposal } from "./model";

/** Xenon's proposal card. Nothing starts until Start: the text is the user's to edit first. */
export function ProposalCard({
  proposal,
  repository,
  taskCount,
  onStarted,
  onMore,
  onDecline,
}: {
  proposal: Proposal;
  repository: Repository;
  /** Every task in the store: the next crewmate is `taskCount % 5`. */
  taskCount: number;
  onStarted: () => void;
  onMore: (draft: NewTaskDraft) => void;
  onDecline: () => void;
}) {
  const [text, setText] = useState(proposal.brief);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const crew = nextCrew(taskCount);
  const brief = text.trim();

  async function start() {
    if (busy || !brief) return;
    setBusy(true);
    setError(undefined);
    try {
      // `start` needs a discovery in this app session, which only the New task form ran so far.
      const worker = chooseWorker(await window.aetheris.discover(), proposal.mode);
      if (!worker) {
        setError("No worker is connected. Open More options to see why.");
        return;
      }
      const { backend, provider, model, account } = worker.option;
      await window.aetheris.startTask({
        repositoryId: proposal.repositoryId,
        mode: worker.mode,
        base: "HEAD",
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
                  onMore({ repositoryId: proposal.repositoryId, brief, mode: proposal.mode })
                }
              >
                More options
              </button>
              <button
                type="submit"
                className="hm-cbtn hm-cbtn-primary"
                aria-keyshortcuts="Meta+Enter"
                disabled={busy || !brief}
              >
                {busy ? "Starting…" : "Start"}
                <span className="hm-kbd" aria-hidden="true">
                  ⌘↵
                </span>
              </button>
            </CardFooter>
          }
        >
          <p className="hm-card-ask">You asked: “{proposal.question}”</p>
          <label className="hm-card-field fx">
            Proposed work
            <textarea
              rows={4}
              required
              maxLength={2000}
              value={text}
              disabled={busy}
              onChange={(event) => setText(event.target.value)}
            />
          </label>
          <p className="hm-card-crew">
            <Avatar agent={crew} size={18} />
            {CREW_NAMES[crew]} takes it
          </p>
        </CardFrame>
      </form>
    </article>
  );
}
