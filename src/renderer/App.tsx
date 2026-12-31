import { useEffect, useState } from "react";
import type { TaskSummary } from "../shared/contracts";
import { createSaver, type Drafts, restore } from "./home/drafts";
import { Home } from "./home/Home";
import type { LabelMode } from "./home/model";
import { type PanelsSetting, parseLabels, parsePanels } from "./home/panels";
import { Settings, type SettingsSection } from "./Settings";

export function App() {
  const [tasks, setTasks] = useState<TaskSummary[]>();
  const [failed, setFailed] = useState(false);
  const [settings, setSettings] = useState<SettingsSection>();
  const [labels, setLabels] = useState<LabelMode>("model");
  const [panels, setPanels] = useState(() => parsePanels(null));
  // Bumped when Settings closes so Home re-reads the registry and model preferences.
  const [rev, setRev] = useState(0);
  // Home mounts only with its drafts, so none arrives after the user started to type.
  const [drafts, setDrafts] = useState<{
    saved: Drafts;
    save: (values: Record<string, unknown>) => void;
  }>();

  useEffect(() => {
    window.aetheris
      .getDrafts()
      .then((stored) =>
        setDrafts({
          saved: restore(stored),
          save: createSaver((write) => {
            window.aetheris.saveDraft(write).catch(() => {});
          }, stored),
        }),
      )
      // Saving nothing keeps what is stored from being overwritten.
      .catch(() => setDrafts({ saved: restore({}), save: () => {} }));
  }, []);

  useEffect(() => {
    window.aetheris
      .getSetting("crewLabels")
      .then((stored) => setLabels(parseLabels(stored)))
      .catch(() => {});
  }, []);

  useEffect(() => {
    window.aetheris
      .getSetting("panels")
      .then((stored) => setPanels(parsePanels(stored)))
      .catch(() => {});
  }, []);

  function changePanels(next: PanelsSetting) {
    setPanels(next);
    window.aetheris.setSetting({ key: "panels", value: next }).catch(() => {});
  }

  function closeSettings() {
    setSettings(undefined);
    setRev((n) => n + 1);
  }

  function changeLabels(next: LabelMode) {
    setLabels(next);
    window.aetheris.setSetting({ key: "crewLabels", value: next }).catch(() => {});
  }

  // A click on the menu-bar count: close Settings and let Home open the oldest waiting card.
  const [showWaiting, setShowWaiting] = useState(false);
  useEffect(() => {
    const take = () =>
      window.aetheris
        .takeShowWaiting()
        .then((asked) => {
          if (!asked) return;
          setSettings(undefined);
          setRev((n) => n + 1);
          setShowWaiting(true);
        })
        .catch(() => {});
    const unsubscribe = window.aetheris.onShowWaiting(take);
    void take();
    return unsubscribe;
  }, []);

  useEffect(() => {
    // Coalesce streaming updates. Never let a slow earlier snapshot replace a newer decision.
    let disposed = false;
    let loading = false;
    let pending = false;
    async function refresh() {
      if (loading) {
        pending = true;
        return;
      }
      loading = true;
      try {
        const snapshot = await window.aetheris.listTasks();
        if (!disposed) {
          setTasks(snapshot);
          setFailed(false);
        }
      } catch {
        if (!disposed) setFailed(true);
      } finally {
        loading = false;
        if (pending && !disposed) {
          pending = false;
          void refresh();
        }
      }
    }
    const unsubscribe = window.aetheris.onTasksChanged(refresh);
    void refresh();
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, []);

  return (
    <>
      <div
        className={settings ? "under-settings" : undefined}
        inert={settings !== undefined}
        aria-hidden={settings !== undefined || undefined}
      >
        {drafts ? (
          <Home
            saved={drafts.saved}
            save={drafts.save}
            tasks={tasks}
            failed={failed}
            labels={labels}
            panels={panels}
            onPanels={changePanels}
            rev={rev}
            settingsOpen={settings !== undefined}
            showWaiting={showWaiting}
            onWaitingShown={() => setShowWaiting(false)}
            onSettings={(section) => setSettings(section ?? "appearance")}
          />
        ) : (
          <main className="hm-home">
            <p className="hm-status" role="status">
              Loading tasks…
            </p>
          </main>
        )}
      </div>
      {settings && (
        <Settings
          section={settings}
          onSection={setSettings}
          onBack={closeSettings}
          panels={panels}
          onPanels={changePanels}
          labels={labels}
          onLabels={changeLabels}
        />
      )}
    </>
  );
}
