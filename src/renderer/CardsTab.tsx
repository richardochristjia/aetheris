import { type ReactNode, useEffect, useState } from "react";
import type { CardRecord, TaskSummary } from "../shared/contracts";
import { AnswerMarkdown } from "./AnswerMarkdown";
import { AttachmentGallery } from "./AttachmentGallery";
import { PermissionCall, shown } from "./home/PermissionCall";
import { parseReport } from "./home/result-report";
import { errorText } from "./task-labels";

const stamp = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

const kinds = {
  permission: "Permission",
  question: "Question",
  plan: "Plan",
  reply: "Report",
  end: "Unfinished turn",
} as const;

/** A long text of an older card stays closed under its first line. */
function Fold({ text, open, children }: { text: string; open: boolean; children: ReactNode }) {
  if (open || (text.length <= 240 && text.split("\n").length <= 4)) return children;
  const first = text
    .split("\n")
    .map((line) => line.replace(/^[#>*\-\s]+/, ""))
    .find(Boolean);
  return (
    <details>
      <summary>{first?.slice(0, 120)}</summary>
      {children}
    </details>
  );
}

/** Every card the task had, newest first, with what the user answered. */
export function CardsTab({ task }: { task: TaskSummary }) {
  const [cards, setCards] = useState<CardRecord[]>();
  const [error, setError] = useState<string>();
  // A string: each task list brings new arrays. A diff and a late cause keep the card refs.
  const changed = JSON.stringify([task.generation, task.cards, task.diff, task.issue]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `changed` only asks for a re-read
  useEffect(() => {
    let disposed = false;
    window.aetheris.listCards(task.id).then(
      (list) => {
        if (disposed) return;
        setCards(list);
        setError(undefined);
      },
      (reason) => {
        if (!disposed) setError(errorText(reason, "Could not load the cards."));
      },
    );
    return () => {
      disposed = true;
    };
  }, [task.id, changed]);
  const report = cards?.find((card) => card.kind === "reply");
  const link = report && (task.pull?.url ?? parseReport(report.text).pr?.url);
  const kept = new Set(task.attachments?.map((image) => image.id));

  return (
    <section aria-label="Card history" className="rec">
      {error && <p role="alert">{error}</p>}
      {!cards ? (
        !error && <p className="muted">Loading cards…</p>
      ) : cards.length === 0 ? (
        <p className="muted">No saved cards for this task.</p>
      ) : (
        <ol className="rec-cards">
          {cards.map((card, i) => {
            const newest = i === 0;
            const { offer, answer, diff, attachments } = card;
            return (
              <li key={`${card.generation}:${card.ref}`}>
                <p className="rec-card-head">
                  <b>{card.kind === "reply" && task.readOnly ? "Answer" : kinds[card.kind]}</b>{" "}
                  <time dateTime={new Date(card.at).toISOString()}>{stamp.format(card.at)}</time>
                </p>
                {offer?.kind === "permission" ? (
                  <details>
                    <summary>Allow {shown(offer.tool)}?</summary>
                    <PermissionCall
                      tool={offer.tool}
                      detail={offer.detail}
                      worktree={task.conversation?.worktree}
                    />
                  </details>
                ) : (
                  <Fold text={card.text} open={newest}>
                    <AnswerMarkdown text={card.text} />
                  </Fold>
                )}
                {!!diff?.files.length && (
                  <ul className="rec-card-files">
                    {diff.files.map((file) => (
                      <li key={file.path}>
                        <code>{file.path}</code>{" "}
                        <span className="hm-diff">
                          +{file.added} −{file.removed}
                        </span>
                      </li>
                    ))}
                    {!!diff.more && <li>and {diff.more} more</li>}
                  </ul>
                )}
                {!!attachments?.length &&
                  (attachments.every((image) => kept.has(image.id)) ? (
                    <AttachmentGallery taskId={task.id} images={attachments} />
                  ) : (
                    <p className="muted">
                      {attachments.length === 1 ? "1 image" : `${attachments.length} images`}, no
                      longer kept
                    </p>
                  ))}
                {answer ? (
                  <Fold text={answer} open={newest}>
                    <p>You: {answer}</p>
                  </Fold>
                ) : (
                  <p className="muted">Not answered</p>
                )}
                {card === report && link && <OpenPullRequest taskId={task.id} url={link} />}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

function OpenPullRequest({ taskId, url }: { taskId: string; url: string }) {
  const [error, setError] = useState<string>();
  return (
    <>
      <button
        type="button"
        className="hm-cbtn hm-cbtn-small"
        onClick={() => {
          setError(undefined);
          window.aetheris
            .openLink({ taskId, url })
            .catch((reason) => setError(errorText(reason, "Could not open the link.")));
        }}
      >
        Open pull request ↗
      </button>
      {error && <p role="alert">{error}</p>}
    </>
  );
}
