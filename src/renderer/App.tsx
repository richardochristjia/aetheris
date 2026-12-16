import { useEffect, useState } from "react";
import type { TaskSummary } from "../shared/contracts";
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
  // Bumped when Settings closes so Home re-reads the registry and the chosen First Mate model.
  const [rev, setRev] = useState(0);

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
        <Home
          tasks={tasks}
          failed={failed}
          labels={labels}
          panels={panels}
          onPanels={changePanels}
          rev={rev}
          onSettings={(section) => setSettings(section ?? "appearance")}
        />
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
