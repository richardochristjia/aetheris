import { useState } from "react";
import type { Repository } from "../../shared/contracts";
import { CoreTile } from "./CoreTile";
import type { Counts } from "./model";

export function TopBar({
  firstRun,
  counts,
  repositories,
  perRepository,
  focus,
  elsewhere,
  onFocus,
  onSettings,
  onNewTask,
  onSearch,
  onShowPanels,
}: {
  firstRun: boolean;
  counts: Counts;
  repositories: readonly Repository[];
  /** Counts by repository name. */
  perRepository: ReadonlyMap<string, Counts>;
  /** The focused repository's id. */
  focus: string | null;
  /** Tasks waiting on you outside the focused repository. */
  elsewhere: number;
  onFocus: (id: string | null) => void;
  onSettings: () => void;
  /** Undefined while tasks are loading or failed: no hand-start then. */
  onNewTask?: () => void;
  onSearch: () => void;
  /** Set while the side rails are hidden. */
  onShowPanels?: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <header className="hm-top">
      <span className="hm-brand">
        <CoreTile size={20} state="idle" />
        Aetheris
      </span>
      {firstRun ? null : open || focus !== null ? (
        <fieldset aria-label="Focus on a project" className="hm-focus">
          <button
            type="button"
            aria-pressed={focus === null}
            className="hm-pill-radio"
            onClick={() => {
              onFocus(null);
              setOpen(false);
            }}
          >
            All projects
          </button>
          {repositories.map((repository) => {
            const mine = perRepository.get(repository.name);
            return (
              <button
                key={repository.id}
                type="button"
                aria-pressed={focus === repository.id}
                aria-label={`${repository.name}: ${mine?.waiting ?? 0} waiting on you, ${mine?.working ?? 0} working`}
                className="hm-pill-radio"
                onClick={() => onFocus(repository.id)}
              >
                <span aria-hidden="true" title={repository.name}>
                  {repository.name}
                </span>
                {mine && (mine.waiting > 0 || mine.working > 0) && (
                  <span className="hm-mono hm-pill-counts" aria-hidden="true">
                    {mine.waiting > 0 && <span className="hm-amber">○{mine.waiting}</span>}
                    {mine.working > 0 && <span className="hm-blue">●{mine.working}</span>}
                  </span>
                )}
              </button>
            );
          })}
          {focus !== null && elsewhere > 0 && (
            <span className="hm-mono hm-elsewhere">{elsewhere} waiting elsewhere</span>
          )}
        </fieldset>
      ) : (
        <button
          type="button"
          className="hm-project"
          aria-expanded={false}
          aria-label={`All projects: ${counts.waiting} waiting on you, ${counts.working} working, ${counts.idle} idle`}
          disabled={repositories.length === 0}
          onClick={() => setOpen(true)}
        >
          <span aria-hidden="true">All projects</span>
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
        </button>
      )}
      <span className="hm-top-actions">
        {onShowPanels && (
          <button type="button" className="hm-ghost" onClick={onShowPanels}>
            Show panels
          </button>
        )}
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
          aria-label="Search tasks, cards and settings"
          onClick={onSearch}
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
        <button type="button" className="hm-ghost" aria-label="Settings" onClick={onSettings}>
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="3" />
            <path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1 7 17M17 7l2.1-2.1" />
          </svg>
        </button>
      </span>
    </header>
  );
}
