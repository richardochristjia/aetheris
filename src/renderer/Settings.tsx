import { useCallback, useEffect, useRef, useState } from "react";
import type { BriefingModel, Repository } from "../shared/contracts";
import { FormIcon } from "./FormIcon";
import { Avatar } from "./home/Avatar";
import type { LabelMode } from "./home/model";
import {
  movePanel,
  modelKey,
  PANELS,
  type PanelId,
  type PanelsSetting,
  pickModel,
  setHidden,
  setScope,
} from "./home/panels";

export type SettingsSection = "appearance" | "panels" | "repositories";
const SECTIONS: { id: SettingsSection; label: string }[] = [
  { id: "appearance", label: "Appearance" },
  { id: "panels", label: "Panels" },
  { id: "repositories", label: "Repositories" },
];
const LABEL_CHOICES: { id: LabelMode; label: string }[] = [
  { id: "model", label: "Model" },
  { id: "key", label: "Task key" },
  { id: "off", label: "Off" },
];

/** Full-window settings over Home. Home stays mounted underneath so its in-memory state survives. */
export function Settings({
  section,
  onSection,
  onBack,
  labels,
  onLabels,
  panels,
  onPanels,
}: {
  section: SettingsSection;
  onSection: (section: SettingsSection) => void;
  onBack: () => void;
  labels: LabelMode;
  onLabels: (labels: LabelMode) => void;
  panels: PanelsSetting;
  onPanels: (panels: PanelsSetting) => void;
}) {
  const back = useRef<HTMLButtonElement>(null);
  useEffect(() => back.current?.focus(), []);
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") onBack();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onBack]);

  return (
    <section className="st fx" aria-label="Settings">
      <div className="st-sheet">
        <header className="st-top">
          <button ref={back} type="button" className="st-btn st-back" onClick={onBack}>
            ‹ Back <span className="st-esc">esc</span>
          </button>
          <h1 className="st-title">Settings</h1>
          <span />
        </header>
        <div className="st-body">
          <nav className="st-nav" aria-label="Settings sections">
            {SECTIONS.map((s) => (
              <button
                key={s.id}
                type="button"
                className="st-btn st-nav-item"
                aria-current={s.id === section ? "page" : undefined}
                onClick={() => onSection(s.id)}
              >
                <FormIcon name={s.id} />
                {s.label}
              </button>
            ))}
          </nav>
          <div className="st-main" key={section}>
            {section === "appearance" && (
              <>
                <h2>Appearance</h2>
                <p>Choose what appears beneath each crewmate on Home.</p>
                <div className="st-preview" aria-hidden="true">
                  <svg aria-hidden="true" viewBox="0 0 550 200" preserveAspectRatio="none">
                    <ellipse cx="275" cy="100" rx="205" ry="70" />
                    <ellipse cx="275" cy="100" rx="140" ry="50" transform="rotate(-24 275 100)" />
                  </svg>
                  <span className="st-core">Xe</span>
                  {(
                    [
                      ["ar", "Sonnet 4.5", "PAY-3"],
                      ["he", "Opus 4.5", "AET-6"],
                      ["kr", "Gemini 3 Pro", "XEN-2"],
                    ] as const
                  ).map(([agent, model, key]) => (
                    <span key={agent} className="st-sample">
                      <Avatar agent={agent} size={32} />
                      {labels === "model" ? model : labels === "key" ? key : null}
                    </span>
                  ))}
                </div>
                <div className="section-heading">
                  <h3>Crew labels</h3>
                  <fieldset aria-label="Crew labels" className="st-seg">
                    {LABEL_CHOICES.map((choice) => (
                      <button
                        key={choice.id}
                        type="button"
                        className="st-btn st-seg-item"
                        aria-pressed={labels === choice.id}
                        onClick={() => onLabels(choice.id)}
                      >
                        {choice.label}
                      </button>
                    ))}
                  </fieldset>
                </div>
              </>
            )}
            {section === "panels" && <PanelsSection panels={panels} onPanels={onPanels} />}
            {section === "repositories" && <RepositoriesSection />}
          </div>
        </div>
      </div>
    </section>
  );
}

const label = (id: PanelId) => PANELS.find((p) => p.id === id)?.label ?? id;

function PanelsSection({
  panels,
  onPanels,
}: {
  panels: PanelsSetting;
  onPanels: (panels: PanelsSetting) => void;
}) {
  const [repositories, setRepositories] = useState<Repository[]>([]);
  const dragged = useRef<PanelId>(undefined);
  useEffect(() => {
    window.aetheris
      .listRepositories()
      .then(setRepositories)
      .catch(() => {});
  }, []);
  const drop = (rail: "left" | "right", index: number) => {
    if (dragged.current) onPanels(movePanel(panels, dragged.current, rail, index));
    dragged.current = undefined;
  };
  return (
    <>
      <h2>Panels</h2>
      <p>
        Drag a panel between the rails, or use its move buttons. Hidden panels keep their place.
      </p>
      {(["left", "right"] as const).map((rail) => (
        <section key={rail} aria-label={`${rail === "left" ? "Left" : "Right"} rail panels`}>
          <h3 className="st-sub">{rail === "left" ? "Left rail" : "Right rail"}</h3>
          <ul
            className="st-list"
            onDragOver={(event) => event.preventDefault()}
            onDrop={() => drop(rail, panels[rail].length)}
          >
            {panels[rail].length === 0 && <li className="st-empty">Drop a panel here</li>}
            {panels[rail].map((id, index) => (
              <li
                key={id}
                className="st-row"
                draggable
                onDragStart={() => {
                  dragged.current = id;
                }}
                onDragOver={(event) => event.preventDefault()}
                onDrop={(event) => {
                  event.stopPropagation();
                  drop(rail, index);
                }}
              >
                <span aria-hidden="true" className="st-grip">
                  ⋮⋮
                </span>
                <span className="st-grow">{label(id)}</span>
                <select
                  aria-label={`${label(id)} repository`}
                  value={panels.scope[id] ?? ""}
                  onChange={(event) => onPanels(setScope(panels, id, event.target.value || null))}
                >
                  <option value="">All repositories</option>
                  {repositories.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="st-btn st-mini"
                  aria-label={`Move ${label(id)} up`}
                  disabled={index === 0}
                  onClick={() => onPanels(movePanel(panels, id, rail, index - 1))}
                >
                  ↑
                </button>
                <button
                  type="button"
                  className="st-btn st-mini"
                  aria-label={`Move ${label(id)} down`}
                  disabled={index === panels[rail].length - 1}
                  onClick={() => onPanels(movePanel(panels, id, rail, index + 1))}
                >
                  ↓
                </button>
                <button
                  type="button"
                  className="st-btn st-mini"
                  aria-label={`Move ${label(id)} to the ${rail === "left" ? "right" : "left"} rail`}
                  onClick={() =>
                    onPanels(movePanel(panels, id, rail === "left" ? "right" : "left", 0))
                  }
                >
                  {rail === "left" ? "→" : "←"}
                </button>
                <input
                  type="checkbox"
                  role="switch"
                  aria-checked={!panels.hidden.includes(id)}
                  aria-label={`Show ${label(id)}`}
                  checked={!panels.hidden.includes(id)}
                  onChange={(event) => onPanels(setHidden(panels, id, !event.target.checked))}
                />
              </li>
            ))}
          </ul>
        </section>
      ))}
    </>
  );
}

function RepositoriesSection() {
  const [repositories, setRepositories] = useState<Repository[]>([]);
  const [models, setModels] = useState<BriefingModel[]>([]);
  const [stored, setStored] = useState<unknown>();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [error, setError] = useState<string>();
  const reload = useCallback(
    () =>
      window.aetheris
        .listRepositories()
        .then(setRepositories)
        .catch(() => {}),
    [],
  );
  useEffect(() => {
    void reload();
    window.aetheris
      .getSetting("firstMateModel")
      .then(setStored)
      .catch(() => {});
    window.aetheris
      .briefingModels()
      .then(setModels)
      .catch(() => {});
  }, [reload]);
  const run = async (action: () => Promise<unknown>) => {
    setError(undefined);
    try {
      await action();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "That did not work.");
    }
    await reload();
  };
  const chosen = pickModel(models, stored);
  return (
    <>
      <div className="section-heading">
        <h2>Repositories</h2>
        <button
          type="button"
          className="primary"
          onClick={() => run(() => window.aetheris.registerRepository())}
        >
          <FormIcon name="plus" />
          Register…
        </button>
      </div>
      <p>Folders Xenon and new tasks can use. Each task key starts with the folder's prefix.</p>
      {error && <p role="alert">{error}</p>}
      {repositories.length === 0 ? (
        <p>Register a repository to get started.</p>
      ) : (
        <h3 className="st-sub">Repository / Prefix</h3>
      )}
      <ul className="st-list">
        {repositories.map((r) => {
          const draft = drafts[r.id] ?? r.prefix;
          return (
            <li key={r.id} className="st-row">
              <FormIcon name="repositories" />
              <span className="st-grow">
                {r.name}{" "}
                <span className="st-dim">
                  {r.tasks} {r.tasks === 1 ? "task" : "tasks"}
                </span>
              </span>
              <input
                aria-label={`Prefix for ${r.name}`}
                value={draft}
                maxLength={3}
                onChange={(event) =>
                  setDrafts({ ...drafts, [r.id]: event.target.value.toUpperCase() })
                }
              />
              <button
                type="button"
                className="st-btn st-mini"
                aria-label={`Rename prefix of ${r.name}`}
                disabled={draft === r.prefix}
                onClick={() =>
                  run(() => window.aetheris.renamePrefix({ id: r.id, prefix: draft })).then(() =>
                    setDrafts(({ [r.id]: _, ...rest }) => rest),
                  )
                }
              >
                Rename prefix
              </button>
              <button
                type="button"
                className="st-btn st-mini danger"
                aria-label={`Remove ${r.name}`}
                disabled={r.tasks > 0}
                title={r.tasks > 0 ? "Repositories with tasks cannot be removed" : undefined}
                onClick={() => run(() => window.aetheris.removeRepository(r.id))}
              >
                Remove
              </button>
            </li>
          );
        })}
      </ul>
      {repositories.some((r) => r.tasks > 0) && (
        <p>Only repositories without tasks can be removed.</p>
      )}
      <div className="section-heading st-model">
        <h3>First Mate model</h3>
        <select
          aria-label="First Mate model"
          value={chosen ? modelKey(chosen) : ""}
          disabled={models.length === 0}
          onChange={(event) => {
            setStored(event.target.value);
            window.aetheris
              .setSetting({ key: "firstMateModel", value: event.target.value })
              .catch(() => {});
          }}
        >
          {models.length === 0 && <option value="">No model signed in</option>}
          {models.map((m) => (
            <option key={modelKey(m)} value={modelKey(m)}>
              {m.label}
            </option>
          ))}
        </select>
      </div>
    </>
  );
}
