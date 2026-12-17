import { z } from "zod";
import type { LabelMode } from "./model";

const panelId = z.enum(["activity", "tasks"]);
export const panelsSetting = z.object({
  left: z.array(panelId).default(["activity"]),
  right: z.array(panelId).default(["tasks"]),
  hidden: z.array(panelId).default([]),
  scope: z.record(z.string(), z.string().nullable()).default({}),
  railsHidden: z.boolean().default(false),
});
export type PanelsSetting = z.infer<typeof panelsSetting>;

/** Stored settings are unvalidated JSON: anything that does not parse falls back to the defaults. */
export function parsePanels(stored: unknown): PanelsSetting {
  const result = panelsSetting.safeParse(stored ?? {});
  return result.success ? result.data : panelsSetting.parse({});
}

export type CardSize = { width: number; height: number };

/** Leave room for the header and footer, but never exceed the stage. */
export function clampCardSize(size: CardSize, bounds: CardSize): CardSize {
  return {
    width: Math.min(bounds.width, Math.max(420, size.width)),
    height: Math.min(bounds.height, Math.max(260, size.height)),
  };
}

/** Crew label choice; anything unknown means the default. */
export function parseLabels(stored: unknown): LabelMode {
  return stored === "key" || stored === "off" ? stored : "model";
}

/** Focus is a repository id or null; the registry decides whether the id still exists. */
export function parseFocus(stored: unknown): string | null {
  return typeof stored === "string" ? stored : null;
}

export type PanelId = z.infer<typeof panelId>;
export const PANELS: readonly { id: PanelId; label: string }[] = [
  { id: "activity", label: "Activity" },
  { id: "tasks", label: "Tasks" },
];

/** Move a panel to `index` of a rail (after removal from wherever it was); a panel is never duplicated. */
export function movePanel(
  setting: PanelsSetting,
  id: PanelId,
  rail: "left" | "right",
  index: number,
): PanelsSetting {
  const left = setting.left.filter((p) => p !== id);
  const right = setting.right.filter((p) => p !== id);
  const target = rail === "left" ? left : right;
  target.splice(Math.max(0, Math.min(index, target.length)), 0, id);
  return { ...setting, left, right };
}

/** Panels of a rail in order, minus the hidden ones. */
export function railPanels(setting: PanelsSetting, rail: "left" | "right"): PanelId[] {
  return setting[rail].filter((id) => !setting.hidden.includes(id));
}

export function setHidden(setting: PanelsSetting, id: PanelId, hide: boolean): PanelsSetting {
  const hidden = setting.hidden.filter((p) => p !== id);
  return { ...setting, hidden: hide ? [...hidden, id] : hidden };
}

export function setScope(
  setting: PanelsSetting,
  id: PanelId,
  repositoryId: string | null,
): PanelsSetting {
  return { ...setting, scope: { ...setting.scope, [id]: repositoryId } };
}

type ModelChoice = { backend: string; provider: string; model: string; account: string };
export const modelKey = (m: ModelChoice) =>
  [m.backend, m.provider, m.model, m.account].join("\u001f");

/** The stored First Mate model if it is still signed in, else the first one. */
export function pickModel<T extends ModelChoice>(
  models: readonly T[],
  stored: unknown,
): T | undefined {
  return models.find((m) => modelKey(m) === stored) ?? models[0];
}
