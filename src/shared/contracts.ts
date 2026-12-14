import { z } from "zod";

export const backend = z.enum(["pi", "claude", "antigravity"]);
export type SessionBackend = z.infer<typeof backend>;
export const taskState = z.enum([
  "prepared",
  "starting",
  "active",
  "awaiting-input",
  "completed",
  "stopped",
  "interrupted",
  "failed",
]);
export type TaskState = z.infer<typeof taskState>;
export function isRunning(state: TaskState) {
  return state === "starting" || state === "active" || state === "awaiting-input";
}

export interface TaskSummary {
  id: string;
  brief: string;
  backend: SessionBackend;
  generation: number;
  state: TaskState;
}

export const newTask = z.strictObject({
  projectToken: z.uuid(),
  base: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .regex(/^[^-\s][^\s]*$/)
    .refine((value) => !value.includes("\0")),
  brief: z.string().trim().min(1).max(8000),
  backend,
});
export type NewTask = z.infer<typeof newTask>;
export interface SelectedProject {
  token: string;
  name: string;
}

export interface DesktopBridge {
  pickRepository(): Promise<SelectedProject | null>;
  prepareTask(details: NewTask): Promise<TaskSummary[]>;
  listTasks(): Promise<TaskSummary[]>;
}

declare global {
  interface Window {
    aetheris: DesktopBridge;
  }
}
