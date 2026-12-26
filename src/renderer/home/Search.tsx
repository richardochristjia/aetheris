import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { type CardMatch, cardMatchLimit, type TaskSummary } from "../../shared/contracts";
import { SECTIONS, type SettingsSection } from "../Settings";
import { stateWord } from "../task-labels";
import { briefTitle, searchSections, searchTasks } from "./model";

interface Option {
  id: string;
  label: string;
  note?: string;
  run: () => void;
}

/** ⌘K: tasks, their saved cards and the settings sections. */
export function Search({
  tasks,
  onClose,
  onTask,
  onCard,
  onSettings,
}: {
  tasks: readonly TaskSummary[];
  onClose: () => void;
  onTask: (taskId: string) => void;
  onCard: (taskId: string) => void;
  onSettings: (section: SettingsSection) => void;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<string>();
  const [cards, setCards] = useState<{ query: string; matches: CardMatch[]; failed?: true }>();
  const needle = query.trim();

  useLayoutEffect(() => {
    dialog.current?.showModal();
  }, []);

  // Closing first hands focus back; what opens next then takes it as it likes.
  const done = (next?: () => void) => {
    dialog.current?.close();
    onClose();
    next?.();
  };
  const latest = useRef(done);
  latest.current = done;
  // On the window and first: focus can leave the dialog, and the card stack listens there too.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      latest.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  useEffect(() => {
    if (!needle) return;
    let disposed = false;
    const timer = setTimeout(() => {
      window.aetheris.findCards(needle).then(
        (matches) => {
          if (!disposed) setCards({ query: needle, matches });
        },
        () => {
          if (!disposed) setCards({ query: needle, matches: [], failed: true });
        },
      );
    }, 120);
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [needle]);

  // Matches of an older query must not be shown.
  const current = needle && cards?.query === needle ? cards : undefined;
  const found = searchTasks(tasks, needle);
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const groups: { name: string; heading: string; options: Option[] }[] = [
    {
      name: "tasks",
      heading: found.more ? `Tasks · ${found.more} more` : "Tasks",
      options: found.tasks.map((task) => ({
        id: `task:${task.id}`,
        label: briefTitle(task.brief),
        note: `${task.key} · ${stateWord(task)}`,
        run: () => onTask(task.id),
      })),
    },
    {
      name: "cards",
      heading:
        current?.matches.length === cardMatchLimit ? `Cards · newest ${cardMatchLimit}` : "Cards",
      options: (current?.matches ?? []).flatMap((match, i) => {
        const task = byId.get(match.taskId);
        if (!task) return [];
        return {
          // Refs repeat across a task's runs.
          id: `card:${match.taskId}:${match.ref}:${i}`,
          label: match.line,
          note: task.key,
          run: () => onCard(match.taskId),
        };
      }),
    },
    {
      name: "settings",
      heading: "Settings",
      options: searchSections(SECTIONS, needle).map((section) => ({
        id: `settings:${section.id}`,
        label: section.label,
        run: () => onSettings(section.id),
      })),
    },
  ].filter((group) => group.options.length > 0);
  const options = groups.flatMap((group) => group.options);
  const at = Math.max(
    0,
    options.findIndex((option) => option.id === picked),
  );
  const active = options[at];
  const domId = (option: Option) => `${id}-${option.id}`;
  const activeId = active && domId(active);
  const status = current?.failed
    ? "Could not search the cards."
    : needle && !current
      ? "Searching…"
      : !active && "No matches";

  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
  }, [activeId]);

  return (
    <dialog ref={dialog} className="hm-search fx glass" aria-label="Search">
      <input
        role="combobox"
        aria-label="Search tasks, cards and settings"
        aria-autocomplete="list"
        aria-expanded={!!active}
        aria-controls={active ? `${id}-list` : undefined}
        aria-activedescendant={activeId}
        placeholder="Search tasks, cards and settings"
        maxLength={200}
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setPicked(undefined);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            const next = options[at + (event.key === "ArrowDown" ? 1 : -1)];
            if (next) setPicked(next.id);
          } else if (event.key === "Enter") {
            event.preventDefault();
            if (active) done(active.run);
          }
        }}
      />
      {active && (
        <div id={`${id}-list`} role="listbox" aria-label="Results" className="hm-search-list">
          {groups.map((group) => (
            // biome-ignore lint/a11y/useSemanticElements: a group of options, not of form fields
            <div key={group.name} role="group" aria-labelledby={`${id}-${group.name}`}>
              <p role="presentation" id={`${id}-${group.name}`} className="hm-search-head">
                {group.heading}
              </p>
              {group.options.map((option) => (
                // biome-ignore lint/a11y/useKeyWithClickEvents: the combobox takes the keys
                <div
                  key={option.id}
                  id={domId(option)}
                  role="option"
                  tabIndex={-1}
                  aria-selected={option === active}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => done(option.run)}
                >
                  <span className="hm-search-label">{option.label}</span>
                  {option.note && <small>{option.note}</small>}
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
      {status && (
        <p role="status" className="hm-search-head">
          {status}
        </p>
      )}
    </dialog>
  );
}
