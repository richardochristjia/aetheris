import { CoreTile } from "./CoreTile";

export interface Counts {
  waiting: number;
  working: number;
  idle: number;
}

export function TopBar({
  counts,
  onNewTask,
  onFocusChat,
}: {
  counts: Counts;
  /** Undefined while tasks are loading or failed: no hand-start then. */
  onNewTask?: () => void;
  onFocusChat: () => void;
}) {
  return (
    <header className="hm-top">
      <span className="hm-brand">
        <CoreTile size={20} state="idle" />
        Aetheris
      </span>
      <span className="hm-project">
        <span aria-hidden="true">All projects</span>
        <span className="hm-sr">{`All projects: ${counts.waiting} waiting on you, ${counts.working} working, ${counts.idle} idle`}</span>
        <span className="hm-counts" aria-hidden="true">
          <span className="hm-count">
            <span className="hm-dot hm-dot-waiting" />
            {counts.waiting}
          </span>
          <span className="hm-count">
            <span className="hm-dot hm-dot-working" />
            {counts.working}
          </span>
          <span className="hm-count">
            <span className="hm-dot hm-dot-idle" />
            {counts.idle}
          </span>
        </span>
      </span>
      <span className="hm-top-actions">
        {onNewTask && (
          <button type="button" className="hm-btn" onClick={onNewTask}>
            <svg
              width="11"
              height="11"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.4"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <path d="M12 5v14M5 12h14" />
            </svg>
            New task
          </button>
        )}
        <button
          type="button"
          className="hm-ghost"
          aria-label="Jump to the Xenon message box"
          onClick={onFocusChat}
        >
          <svg
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.5-3.5" />
          </svg>
          <span className="hm-mono">⌘K</span>
        </button>
      </span>
    </header>
  );
}
