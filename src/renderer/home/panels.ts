import { z } from "zod";

// The Phase 5 layout shape. Phase 2 only reads and writes `railsHidden`; the rest round-trips.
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
