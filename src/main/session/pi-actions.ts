import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import type { ActionDetail } from "../../shared/session";
import {
  ATTACH_IMAGE_TOOL,
  patchLines,
  type SessionContext,
  toolAction,
  toolInput,
} from "./manager";

const patchResult = z.object({ details: z.object({ patch: z.string() }) });

// Raw arguments, before Pi prepares them: edits can be a JSON string, one object or top-level.
function edits(args: unknown): unknown[] {
  const { edits: listed, oldText, newText } = z.looseObject({}).safeParse(args).data ?? {};
  let parsed = listed;
  if (typeof parsed === "string")
    try {
      parsed = JSON.parse(parsed);
    } catch {
      parsed = undefined;
    }
  return [...[parsed ?? []].flat(), { oldText, newText }];
}

function piAction(tool: string, args: unknown): ActionDetail {
  const field = toolInput(args);
  const command = field("command");
  if (tool === "bash" && command !== undefined) return { kind: "command", command };
  const path = field("path") ?? field("file_path");
  if (tool === "edit" && path !== undefined) {
    const lines = edits(args).flatMap((edit) => {
      const side = toolInput(edit);
      return [...patchLines("-", side("oldText")), ...patchLines("+", side("newText"))];
    });
    return { kind: "edit", path, patch: lines.join("\n") };
  }
  if (tool === "write" && path !== undefined) {
    const patch = patchLines("+", field("content")).join("\n");
    return { kind: "edit", path, write: true, patch };
  }
  return toolAction(tool, args);
}

// The hunks of Pi's patch, without the two file names above them.
function hunks(result: unknown) {
  const lines = patchResult.safeParse(result).data?.details.patch.replace(/\n$/, "").split("\n");
  const first = lines?.findIndex((line) => line.startsWith("@@")) ?? -1;
  return first < 0 ? undefined : lines?.slice(first).join("\n");
}

/** The live list's entries, for the worker's session and, with `helper`, a helper's. */
export function emitPiAction(
  event: AgentSessionEvent,
  emit: SessionContext["emit"],
  helper?: string,
) {
  if (event.type !== "tool_execution_start" && event.type !== "tool_execution_end") return;
  if (event.toolName === ATTACH_IMAGE_TOOL) return;
  // Pi's call ids can repeat between a helper and its worker.
  const id = helper ? `${helper}:${event.toolCallId}` : event.toolCallId;
  if (event.type === "tool_execution_start") {
    const detail = piAction(event.toolName, event.args);
    emit({ type: "action", id, ...(helper && { helper: true }), detail });
    return;
  }
  const patch = hunks(event.result);
  emit({
    type: "action-end",
    id,
    ...(event.isError && { failed: true }),
    ...(patch && { patch }),
  });
}
