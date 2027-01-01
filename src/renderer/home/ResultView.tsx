import { useId, useState } from "react";
import { AnswerMarkdown } from "../AnswerMarkdown";
import { AttachmentGallery } from "../AttachmentGallery";
import { ChangesTab } from "../ChangesTab";
import { overlapFiles } from "../task-labels";
import type { TaskCard } from "./model";
import type { Report } from "./result-report";

type ResultCard = Extract<TaskCard, { kind: "result" }>;
type TabId = "summary" | "calls" | "checks" | "changes";

const CHECKS = {
  passed: "checks passed",
  failed: "checks failed",
  running: "checks running",
  none: "no checks",
} as const;
const REVIEWS = {
  approved: "approved",
  changes: "changes requested",
  needed: "review needed",
} as const;

const MARKS = { done: "✓", failed: "✕", skipped: "–", incomplete: "•" } as const;
/** A result card's body: the worker's report as Summary, Your call, Checks and Changes. */
export function ResultView({
  card,
  report,
  text,
  onReply,
}: {
  card: ResultCard;
  report: Report;
  /** The reply text, shown as markdown when the report has nothing to read. */
  text?: string;
  onReply(prefill: string): void;
}) {
  const id = useId();
  // The tab belongs to one card stamp: a new reply opens on Summary again.
  const [picked, setPicked] = useState<{ stamp: string; id: TabId }>({
    stamp: "",
    id: "summary",
  });
  const task = card.task;
  const files = card.diff?.files ?? [];
  const fileCount = files.length + (card.diff?.more ?? 0);
  const steps = task.workflow?.steps ?? [];
  const tiles = [
    ...report.tests,
    ...(report.fixes !== undefined ? [{ label: "review fixes", value: report.fixes }] : []),
  ];
  const pull = task.pull;
  // GitHub's checks replace the report's word on CI.
  const ci = pull ? undefined : report.ci;
  const hasChecks = tiles.length > 0 || !!ci || steps.length > 0;
  const tabs: { id: TabId; label: string; count?: number; amber?: boolean }[] = [
    { id: "summary", label: "Summary" },
    ...(report.calls.length
      ? [{ id: "calls" as const, label: "Your call", count: report.calls.length, amber: true }]
      : []),
    ...(hasChecks
      ? [{ id: "checks" as const, label: "Checks", count: steps.length || undefined }]
      : []),
    ...(files.length || task.overlaps
      ? [{ id: "changes" as const, label: "Changes", count: fileCount || undefined }]
      : []),
  ];
  const want = picked.stamp === card.stamp ? picked.id : "summary";
  const tab = tabs.some((t) => t.id === want) ? want : "summary";
  const choose = (next: TabId) => setPicked({ stamp: card.stamp, id: next });

  const added = card.diff?.added ?? 0;
  const removed = card.diff?.removed ?? 0;
  // A tick only for what GitHub reports; the report's own words are "as stated".
  const chips = pull ? (
    <>
      <span className={pull.state === "closed" ? "hm-pill-ok hm-pill-muted" : "hm-pill-ok"}>
        {pull.state !== "closed" && (
          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path
              d="M5 12l5 5 9-10"
              stroke="currentColor"
              strokeWidth="3"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        )}
        PR #{pull.number} {pull.state}
      </span>
      <span className={pull.checks === "failed" ? "hm-pr-fact hm-pr-bad" : "hm-pr-fact"}>
        {CHECKS[pull.checks]}
      </span>
      {pull.review && (
        <span className={pull.review === "changes" ? "hm-pr-fact hm-pr-bad" : "hm-pr-fact"}>
          {REVIEWS[pull.review]}
        </span>
      )}
    </>
  ) : report.pr ? (
    <span className="hm-pill-ok hm-pill-muted">
      {report.pr.number ? `PR #${report.pr.number}` : "Pull request"} · as stated
    </span>
  ) : null;
  const plural = (n: number, word: string) => (n === 1 ? word.replace(/s$/, "") : word);
  const stats: [string, string][] = [
    ...(report.commits
      ? [
          [String(report.commits), `${plural(report.commits, "commits")} as stated`] as [
            string,
            string,
          ],
        ]
      : []),
    ...(fileCount ? [[String(fileCount), plural(fileCount, "files")] as [string, string]] : []),
    ...(report.tests[0]
      ? [[String(report.tests[0].value), "tests as stated"] as [string, string]]
      : []),
  ];
  const attachments = (task.conversation ?? task.saved)?.attachments;
  const parsed = report.shipped.length > 0 || report.calls.length > 0 || !!report.review;

  return (
    <>
      {(chips || stats.length > 0 || added + removed > 0) && (
        <div className="hm-plan-head">
          {chips}
          <span className="hm-stats">
            {stats.map(([value, label]) => (
              <span key={label}>
                <b>{value}</b> {label}
              </span>
            ))}
            {added + removed > 0 && (
              <span>
                <b className="hm-add">+{added}</b> <b className="hm-del">−{removed}</b>
              </span>
            )}
          </span>
        </div>
      )}
      {tabs.length > 1 && (
        <div className="hm-plan-tabs hm-result-tabs" role="tablist" aria-label="Result sections">
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              className="hm-ptab"
              id={`${id}-${t.id}`}
              role="tab"
              aria-selected={t.id === tab}
              aria-controls={`${id}-panel`}
              onClick={() => choose(t.id)}
            >
              {t.label}
              {t.count !== undefined && (
                <span className={t.amber ? "hm-ptab-n hm-ptab-amber" : "hm-ptab-n"}>{t.count}</span>
              )}
            </button>
          ))}
        </div>
      )}
      <div
        id={`${id}-panel`}
        className="hm-plan-body hm-result-body"
        {...(tabs.length > 1 ? { role: "tabpanel", "aria-labelledby": `${id}-${tab}` } : {})}
      >
        {tab === "summary" && (
          <>
            {!!attachments?.length && <AttachmentGallery taskId={task.id} images={attachments} />}
            {report.shipped.length > 0 && (
              <>
                <h4 className="hm-plan-label">What shipped</h4>
                <ul className="hm-shipped">
                  {report.shipped.map((line) => (
                    <li key={line}>
                      <AnswerMarkdown text={line} />
                    </li>
                  ))}
                </ul>
              </>
            )}
            {report.calls.length > 0 && (
              <div className="hm-alert">
                <span className="hm-alert-n">{report.calls.length}</span>
                <span className="hm-alert-text">
                  <b>
                    {report.calls.length}{" "}
                    {report.calls.length === 1 ? "thing needs" : "things need"} your call
                  </b>
                  <span>
                    {report.calls
                      .map((c) => c.title)
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </span>
                <button
                  type="button"
                  className="hm-cbtn hm-cbtn-small"
                  onClick={() => choose("calls")}
                >
                  Review
                </button>
              </div>
            )}
            {report.review && (
              <>
                <h4 className="hm-plan-label">Review</h4>
                <p className="hm-result-review">{report.review}</p>
              </>
            )}
            {(!parsed || report.rest) && (text ?? "").trim() && (
              <AnswerMarkdown text={parsed ? report.rest : (text as string)} />
            )}
          </>
        )}
        {tab === "calls" && (
          <ol className="hm-calls">
            {report.calls.map((call, i) => (
              <li key={call.title + call.text}>
                <span className="hm-call-n">{i + 1}</span>
                <span className="hm-call-text">
                  {call.title && <b>{call.title}</b>}
                  <span>{call.text}</span>
                </span>
                <button
                  type="button"
                  className="hm-cbtn hm-cbtn-small hm-cbtn-ghost"
                  onClick={() => onReply(`About ${i + 1}: `)}
                >
                  Reply
                </button>
              </li>
            ))}
          </ol>
        )}
        {tab === "checks" && (
          <>
            {(tiles.length > 0 || ci) && (
              <>
                <p className="hm-pr-fact">As stated in the report:</p>
                <div className="hm-check-tiles">
                  {tiles.map((x) => (
                    <span key={x.label}>
                      <b>{x.value}</b> {x.label}
                    </span>
                  ))}
                  {ci && (
                    <span>
                      <b>{ci}</b> CI
                    </span>
                  )}
                </div>
              </>
            )}
            {steps.length > 0 && (
              <ul className="hm-step-marks">
                {steps.map((s) => (
                  <li key={s.name} data-state={s.status}>
                    <span aria-hidden>{MARKS[s.status]}</span>
                    <b>{s.name}</b> <span className="hm-step-word">{s.status}</span>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
        {tab === "changes" && (
          <>
            <ChangesTab key={task.id} task={task} />
            {task.overlaps && (
              <section aria-label="Overlap">
                <h4 className="hm-plan-label">Also changed in</h4>
                <ul className="hm-file-rows">
                  {task.overlaps.map((o) => (
                    <li key={o.key}>
                      {o.key}: {overlapFiles(o)}
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </>
        )}
      </div>
    </>
  );
}
