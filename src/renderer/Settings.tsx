import { useCallback, useEffect, useRef, useState } from "react";
import { errorText } from "./task-labels";
import type { ActionPermissionMode, BriefingModel, Repository } from "../shared/contracts";
import type { ModelOption } from "../shared/session";
import { FormIcon } from "./FormIcon";
import { Avatar } from "./home/Avatar";
import { type LabelMode, readWorkerPreference, type WorkerPreference } from "./home/model";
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

export type SettingsSection = "appearance" | "panels" | "repositories" | "models";
export const SECTIONS: { id: SettingsSection; label: string }[] = [
  { id: "appearance", label: "Appearance" },
  { id: "panels", label: "Panels" },
  { id: "repositories", label: "Repositories" },
  { id: "models", label: "Models" },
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
      <button
        ref={back}
        type="button"
        className="btn btn-ghost st-back"
        aria-label="Back to Home"
        onClick={onBack}
      >
        <FormIcon name="chevronLeft" />
        Home <span className="st-esc">esc</span>
      </button>
      <div className="st-sheet glass">
        <h1 className="st-title">Settings</h1>
        <div role="tablist" aria-label="Settings sections" className="st-tabs">
          {SECTIONS.map((s) => (
            <button
              key={s.id}
              type="button"
              role="tab"
              aria-selected={s.id === section}
              onClick={() => onSection(s.id)}
            >
              {s.label}
            </button>
          ))}
        </div>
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
                <fieldset aria-label="Crew labels" className="seg">
                  {LABEL_CHOICES.map((choice) => (
                    <button
                      key={choice.id}
                      type="button"
                      aria-pressed={labels === choice.id}
                      onClick={() => onLabels(choice.id)}
                    >
                      {choice.label}
                    </button>
                  ))}
                </fieldset>
              </div>
              <EditorRow />
            </>
          )}
          {section === "panels" && <PanelsSection panels={panels} onPanels={onPanels} />}
          {section === "repositories" && <RepositoriesSection />}
          {section === "models" && <ModelsSection />}
        </div>
      </div>
    </section>
  );
}

/** The app Open in editor starts. Only the main process can name it, from its own dialog. */
function EditorRow() {
  const [app, setApp] = useState<string | null>(null);
  const [error, setError] = useState<string>();
  useEffect(() => {
    window.aetheris.getSetting("editor").then(
      (value) => setApp(typeof value === "string" ? value : null),
      (reason) => setError(errorText(reason, "Could not read the setting.")),
    );
  }, []);
  return (
    <>
      <div className="section-heading">
        <h3>Editor</h3>
        <span>{app ? app.replace(/^.*\//, "").replace(/\.app$/, "") : "Asked the first time"}</span>
        <button
          type="button"
          className="btn btn-ghost"
          aria-label="Change editor"
          onClick={() => {
            setError(undefined);
            window.aetheris.chooseEditor().then(
              (chosen) => chosen && setApp(chosen),
              (reason) => setError(errorText(reason, "Could not choose an editor.")),
            );
          }}
        >
          Change…
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
    </>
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
      <div className="st-row">
        <span className="st-grow">
          Side panels <span className="st-dim">Both rails on Home. ⌘. does the same.</span>
        </span>
        <input
          type="checkbox"
          role="switch"
          aria-checked={!panels.railsHidden}
          aria-label="Side panels"
          checked={!panels.railsHidden}
          onChange={(event) => onPanels({ ...panels, railsHidden: !event.target.checked })}
        />
      </div>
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
                  className="btn btn-well btn-sm"
                  aria-label={`Move ${label(id)} up`}
                  disabled={index === 0}
                  onClick={() => onPanels(movePanel(panels, id, rail, index - 1))}
                >
                  ↑
                </button>
                <button
                  type="button"
                  className="btn btn-well btn-sm"
                  aria-label={`Move ${label(id)} down`}
                  disabled={index === panels[rail].length - 1}
                  onClick={() => onPanels(movePanel(panels, id, rail, index + 1))}
                >
                  ↓
                </button>
                <button
                  type="button"
                  className="btn btn-well btn-sm"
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
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [branches, setBranches] = useState<Record<string, string>>({});
  const [error, setError] = useState<string>();
  const [confirming, setConfirming] = useState<string>();
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);
  const cancel = useRef<HTMLButtonElement>(null);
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
  }, [reload]);
  const run = async (action: () => Promise<unknown>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    setError(undefined);
    try {
      await action();
    } catch (failure) {
      setError(errorText(failure, "Could not save repository changes."));
    } finally {
      await reload();
      inFlight.current = false;
      setSaving(false);
    }
  };
  const saveActionPermission = (id: string, mode: ActionPermissionMode) => {
    setConfirming(undefined);
    return run(async () => {
      await window.aetheris.setRepositoryActionPermission({ id, mode });
      setRepositories((rows) =>
        rows.map((r) => (r.id === id ? { ...r, actionPermissionMode: mode } : r)),
      );
    });
  };
  const locked = saving || confirming !== undefined;
  return (
    <>
      <div className="st-repositories-heading">
        <h2>Repositories</h2>
        <button
          type="button"
          className="btn btn-primary"
          disabled={locked}
          onClick={() => run(() => window.aetheris.registerRepository())}
        >
          <FormIcon name="plus" />
          Register…
        </button>
      </div>
      <p>Folders Xenon and new tasks can use. Each task key starts with the folder's prefix.</p>
      <p>
        New tasks start from the working branch and deliver to it. Leave it empty to use the
        remote's default branch.
      </p>
      {error && <p role="alert">{error}</p>}
      {repositories.length === 0 ? (
        <p>Register a repository to get started.</p>
      ) : (
        <>
          <h3 className="st-sub">Action permissions</h3>
          <p>
            Pi and Claude workers read and edit inside their own worktree without asking. A
            repository’s mode covers the rest, and changing it only affects future tool requests.
            Questions and plan approvals still ask. To stop asking for one task only, choose Allow
            all for this task on its permission card.
          </p>
        </>
      )}
      <div role="status">{saving ? "Saving repository changes…" : ""}</div>
      <ul className="st-list" aria-busy={saving}>
        {repositories.map((r) => {
          const draft = drafts[r.id] ?? r.prefix;
          const permissionControl = `action-permission-${r.id}`;
          return (
            <li key={r.id}>
              <div className="st-row">
                <FormIcon name="repositories" />
                <span className="st-grow">
                  {r.name}{" "}
                  <span className="st-dim">
                    {r.tasks} {r.tasks === 1 ? "task" : "tasks"}
                  </span>
                </span>
                <select
                  id={permissionControl}
                  aria-label={`Action permissions for ${r.name}`}
                  value={r.actionPermissionMode}
                  disabled={locked}
                  onChange={(event) => {
                    if (event.target.value === "auto-allow") {
                      setConfirming(r.id);
                      requestAnimationFrame(() => cancel.current?.focus());
                    } else {
                      void saveActionPermission(r.id, "ask");
                    }
                  }}
                >
                  <option value="ask">Ask each time</option>
                  <option value="auto-allow">Auto-allow</option>
                </select>
                <input
                  aria-label={`Prefix for ${r.name}`}
                  value={draft}
                  maxLength={3}
                  disabled={locked}
                  onChange={(event) =>
                    setDrafts({ ...drafts, [r.id]: event.target.value.toUpperCase() })
                  }
                />
                <button
                  type="button"
                  className="btn btn-well btn-sm"
                  aria-label={`Rename prefix of ${r.name}`}
                  disabled={locked || draft === r.prefix}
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
                  className="btn btn-danger btn-sm"
                  aria-label={`Remove ${r.name}`}
                  disabled={locked || r.tasks > 0}
                  title={r.tasks > 0 ? "Repositories with tasks cannot be removed" : undefined}
                  onClick={() => run(() => window.aetheris.removeRepository(r.id))}
                >
                  Remove
                </button>
              </div>
              <form
                className="st-row"
                onSubmit={(event) => {
                  event.preventDefault();
                  const typed = branches[r.id];
                  if (locked || typed === undefined) return;
                  void run(async () => {
                    await window.aetheris.setRepositoryBranch({
                      id: r.id,
                      branch: typed.trim() || null,
                    });
                    setBranches(({ [r.id]: _, ...rest }) => rest);
                  });
                }}
              >
                <span className="st-dim">Working branch</span>
                <input
                  className="st-grow"
                  aria-label={`Working branch of ${r.name}`}
                  value={branches[r.id] ?? r.branch ?? ""}
                  placeholder="default branch"
                  maxLength={255}
                  disabled={locked}
                  onChange={(event) => setBranches({ ...branches, [r.id]: event.target.value })}
                />
                <button
                  type="submit"
                  className="btn btn-well btn-sm"
                  aria-label={`Save branch of ${r.name}`}
                  disabled={
                    locked || (branches[r.id]?.trim() ?? r.branch ?? "") === (r.branch ?? "")
                  }
                >
                  Save branch
                </button>
              </form>
              {confirming === r.id && (
                <fieldset aria-label={`Enable Auto-allow for ${r.name}?`}>
                  <p id={`action-permission-warning-${r.id}`}>
                    Enable Auto-allow for {r.name}? Pi and Claude workers already read and edit
                    inside their worktree. Now editing workers can run other eligible actions
                    without asking too. Shell commands can access files outside the checkout.
                  </p>
                  <button
                    ref={cancel}
                    type="button"
                    className="btn btn-well btn-sm"
                    aria-describedby={`action-permission-warning-${r.id}`}
                    onClick={() => {
                      setConfirming(undefined);
                      requestAnimationFrame(() =>
                        document.getElementById(permissionControl)?.focus(),
                      );
                    }}
                  >
                    Cancel
                  </button>{" "}
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    onClick={() => saveActionPermission(r.id, "auto-allow")}
                  >
                    Enable Auto-allow
                  </button>
                </fieldset>
              )}
            </li>
          );
        })}
      </ul>
      {repositories.some((r) => r.tasks > 0) && (
        <p>Only repositories without tasks can be removed.</p>
      )}
    </>
  );
}

function ModelsSection() {
  const [models, setModels] = useState<BriefingModel[]>([]);
  const [stored, setStored] = useState<unknown>();
  const [workers, setWorkers] = useState<ModelOption[]>();
  const [preference, setPreference] = useState<WorkerPreference>();
  const [discoveryFailed, setDiscoveryFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);

  useEffect(() => {
    window.aetheris
      .getSetting("firstMateModel")
      .then(setStored)
      .catch(() => {});
    window.aetheris
      .briefingModels()
      .then(setModels)
      .catch(() => {});
    void readWorkerPreference().then(setPreference);
    window.aetheris
      .discover()
      .then((connections) =>
        setWorkers(connections.flatMap((c) => c.options.filter((o) => o.roles.includes("worker")))),
      )
      .catch(() => {
        setWorkers([]);
        setDiscoveryFailed(true);
      });
  }, []);

  async function saveWorker(key: string) {
    const worker = workers?.find((o) => modelKey(o) === key);
    if (saving || (key !== "" && !worker)) return;
    const value = worker
      ? {
          backend: worker.backend,
          provider: worker.provider,
          account: worker.account,
          model: worker.model,
        }
      : null;
    setSaving(true);
    setSaveFailed(false);
    try {
      await window.aetheris.setSetting({ key: "workerModel", value });
      setPreference(value);
    } catch {
      setSaveFailed(true);
    } finally {
      setSaving(false);
    }
  }

  const chosen = pickModel(models, stored);
  const loading = !workers || preference === undefined;
  const saved = preference && preference !== "unreadable" ? preference : undefined;
  const savedWorker = saved && workers?.find((o) => modelKey(o) === modelKey(saved));
  const status = loading
    ? "Checking default worker and connections…"
    : saving
      ? "Saving default worker…"
      : preference === "unreadable"
        ? "Could not read the default worker. Choose a worker or Automatic."
        : discoveryFailed
          ? "Could not check worker connections. Reopen Models to try again."
          : saved && !savedWorker
            ? `Unavailable: ${saved.backend} · ${saved.provider} · ${saved.account} · ${saved.model}. Choose a replacement or Automatic.`
            : (savedWorker?.label ??
              (workers?.length
                ? "Uses the first eligible worker."
                : "No worker models connected."));

  return (
    <>
      <h2>Models</h2>
      <p>Choose a First Mate model and a default worker for new Ordinary and Forge tasks.</p>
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
      <div className="section-heading st-model">
        <h3>Default worker</h3>
        <select
          aria-label="Default worker"
          aria-describedby="default-worker-status"
          value={
            loading || preference === "unreadable" || (saved && !savedWorker)
              ? "unresolved"
              : savedWorker
                ? modelKey(savedWorker)
                : ""
          }
          disabled={loading || saving}
          onChange={(event) => void saveWorker(event.target.value)}
        >
          <option value="unresolved" disabled hidden>
            {loading
              ? "Checking workers…"
              : saved
                ? "Default worker unavailable"
                : "Default worker unreadable"}
          </option>
          <option value="">Automatic</option>
          {workers?.map((worker) => (
            <option key={modelKey(worker)} value={modelKey(worker)}>
              {worker.label}
            </option>
          ))}
        </select>
      </div>
      <p id="default-worker-status" role="status">
        {status}
      </p>
      {saveFailed && (
        <p role="alert">Could not save the default worker. Previous preference kept.</p>
      )}
    </>
  );
}
