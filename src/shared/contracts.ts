import { z } from "zod";

import { backend, selection, type Connection } from "./session";
export { backend };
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
  issue?: string;
}

export const newTask = selection.extend({
  projectToken: z.uuid(),
  base: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .regex(/^[^-\s][^\s]*$/)
    .refine((value) => !value.includes("\0")),
  brief: z.string().trim().min(1).max(8000),
});
export type NewTask = z.infer<typeof newTask>;
export interface SelectedProject {
  token: string;
  name: string;
}

export interface DesktopBridge {
  pickRepository(): Promise<SelectedProject | null>;
  discover(): Promise<Connection[]>;
  startTask(details: NewTask): Promise<TaskSummary[]>;
  onTasksChanged(listener: () => void): () => void;
  listTasks(): Promise<TaskSummary[]>;
}

declare global {
  interface Window {
    aetheris: DesktopBridge;
  }
}
