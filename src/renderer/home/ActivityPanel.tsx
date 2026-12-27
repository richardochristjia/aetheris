import { type ActivityLine, activityOpacity, clockTime, FOCUS_DIM, isDimmed } from "./model";

/** Oldest line first, fading with rank; the newest line sits at the bottom. */
export function ActivityPanel({
  lines,
  focus = null,
}: {
  lines: readonly ActivityLine[];
  /** Repository name kept lit; lines of the others dim. */
  focus?: string | null;
}) {
  return (
    <section className="hm-panel" aria-label="Activity">
      <h2 className="hm-panel-title">Activity</h2>
      <ol className="hm-activity">
        {lines.map((line, rank) => (
          <li
            key={line.id}
            className="hm-activity-line"
            style={{
              opacity:
                activityOpacity(rank, lines.length) *
                (isDimmed(focus, line.repository) ? FOCUS_DIM : 1),
            }}
          >
            <span className="hm-activity-time">{clockTime(line.at)}</span>
            <span
              className={line.waiting ? "hm-activity-text hm-amber" : "hm-activity-text"}
              data-wrap={line.wrap}
            >
              <span className="hm-activity-key">{line.key}</span> {line.text}
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}
