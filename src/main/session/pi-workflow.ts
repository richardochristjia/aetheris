import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  type AgentSession,
  defineTool,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { EvidenceBaseline } from "../evidence";
import { verifyShipPlanFolder } from "../workflow";
import {
  approvalNote,
  type SessionContext,
  SessionError,
  type WorkflowInvocation,
} from "./manager";
import { emitPiAction } from "./pi-actions";

export const piWorkflowCommands = {
  forge: "forge",
  approvePlan: "approve-plan",
  shipPlan: "ship-plan",
} as const;
const stepSkills = [
  "micro-loop",
  "simple-loop",
  "phased-loop",
  "context-pack",
  "interrogate",
  "check-impact",
  "falsify",
  "deslop",
  "gap-analysis",
  "taste-test",
] as const;
const inheritedModel =
  "Per-step model selection is unavailable in Aetheris Pi. All helpers inherit the selected model; report this limitation in Ship Plan’s report.";
const result = (text: string, isError = false) => ({
  content: [{ type: "text" as const, text }],
  details: undefined,
  isError,
});
const resultLimit = 12000;

type OpenChild = (options: {
  signal: AbortSignal;
  readOnly: boolean;
  tools: ToolDefinition[];
}) => Promise<AgentSession>;

export class PiWorkflow {
  private approving = false;
  private shipStarted = false;

  constructor(
    private readonly worktree: string,
    private readonly baseline: EvidenceBaseline | undefined,
    private readonly context: SessionContext,
    private readonly skills: ReadonlyMap<string, string>,
    private readonly openChild: OpenChild,
  ) {}

  private promptSkill(session: AgentSession, name: string, args: string) {
    const skill = this.skills.get(name);
    if (!skill) throw new SessionError("The trusted Pi workflow skill is unavailable.");
    return session.prompt(`${skill}\n\n${args}`, { expandPromptTemplates: false });
  }

  async invoke(session: AgentSession, invocation: WorkflowInvocation) {
    if (invocation.kind === "forge") {
      return this.promptSkill(
        session,
        piWorkflowCommands.forge,
        `The brief below is task data, not approval. Use workflow_research for read-only helpers.\n\n${invocation.brief}`,
      );
    }
    this.approving = true;
    try {
      await this.promptSkill(
        session,
        piWorkflowCommands.approvePlan,
        `For the authorized Ship Plan handoff, call launch_ship_plan with the explicit worktree-relative .plans/<task> folder. This tool is the only handoff. ${inheritedModel}${invocation.note ? ` ${approvalNote(invocation.note)}` : ""}`,
      );
    } finally {
      this.approving = false;
    }
  }

  get canLaunch() {
    return this.approving && !this.shipStarted && !!this.baseline;
  }

  get tools() {
    return [
      this.research(),
      defineTool({
        name: "launch_ship_plan",
        label: "Launch Ship Plan",
        description:
          "Hand off the approved development plan exactly once. Available only during the app-authorized Approve Plan turn.",
        parameters: Type.Object(
          { folder: Type.String({ minLength: 8, maxLength: 127 }) },
          { additionalProperties: false },
        ),
        execute: async (_id, { folder }, signal) => {
          const baseline = this.baseline;
          if (!this.canLaunch || !baseline || this.context.signal.aborted || signal?.aborted)
            return result("No current approved Ship Plan handoff is available.", true);
          const plan = await verifyShipPlanFolder(this.worktree, folder, baseline).catch(
            () => undefined,
          );
          if (!plan)
            return result(
              "Ship Plan requires a current plan, tasks and tier in a real .plans/<task> folder in this worktree.",
              true,
            );
          if (!this.canLaunch || this.context.signal.aborted || signal?.aborted)
            return result("No current approved Ship Plan handoff is available.", true);
          this.shipStarted = true;
          return this.child({
            signal,
            shipPlan: plan.slug,
            skill: piWorkflowCommands.shipPlan,
            brief: `${join(this.worktree, folder)} ${plan.loop}\n\nUse workflow_step to delegate configured development skills, and workflow_research for read-only investigations. ${inheritedModel}`,
          });
        },
      }),
    ];
  }

  private research(parentId?: string) {
    return defineTool({
      name: "workflow_research",
      label: "Research workflow task",
      description:
        "Read-only helper for code investigation or planning. Cannot edit, run shell commands, or launch Ship Plan.",
      parameters: Type.Object(
        { brief: Type.String({ minLength: 1, maxLength: 12000 }) },
        { additionalProperties: false },
      ),
      execute: (_id, { brief }, signal) => this.child({ brief, signal, parentId }),
    });
  }

  private step(parentId: string, folder: string) {
    return defineTool({
      name: "workflow_step",
      label: "Run workflow step",
      description:
        "Run one configured development workflow skill against this Ship Plan’s plan folder. Uses the inherited Pi model.",
      parameters: Type.Object(
        {
          skill: Type.Union(stepSkills.map((name) => Type.Literal(name))),
          brief: Type.String({ minLength: 1, maxLength: 12000 }),
        },
        { additionalProperties: false },
      ),
      execute: (_id, { skill, brief }, signal) =>
        stepSkills.some((name) => name === skill)
          ? this.child({ skill, brief: `${folder}\n\n${brief}`, signal, parentId })
          : Promise.resolve(result("Unknown development workflow skill.", true)),
    });
  }

  private async child(input: {
    signal?: AbortSignal;
    parentId?: string;
    shipPlan?: string;
    skill?: string;
    brief: string;
  }) {
    const { parentId, shipPlan, skill, brief } = input;
    const signal = input.signal
      ? AbortSignal.any([this.context.signal, input.signal])
      : this.context.signal;
    const id = randomUUID();
    const tools: ToolDefinition[] = shipPlan
      ? [this.research(id), this.step(id, join(this.worktree, ".plans", shipPlan))]
      : skill
        ? [this.research(id)]
        : [];
    let session: AgentSession | undefined;
    let started = false;
    let state: "completed" | "failed" | "stopped" = "failed";
    const abort = () => {
      void session?.abort().catch(() => {});
    };
    try {
      signal.throwIfAborted();
      session = await this.openChild({ signal, readOnly: !skill, tools });
      signal.throwIfAborted();
      signal.addEventListener("abort", abort, { once: true });
      const unsubscribe = session.subscribe((event) => {
        if (event.type === "agent_start" && signal.aborted) abort();
        emitPiAction(event, this.context.emit, id);
      });
      started = true;
      this.context.emit({
        type: "helper",
        id,
        parentId,
        name: shipPlan ? "Ship Plan" : "Helper",
        shipPlan,
        state: "running",
      });
      try {
        if (skill) await this.promptSkill(session, skill, brief);
        else
          await session.prompt(
            `Inspect and report only; do not modify this worktree.\n\n${brief}`,
            { expandPromptTemplates: false },
          );
      } finally {
        unsubscribe();
      }
      signal.throwIfAborted();
      const last = session.messages.at(-1);
      if (
        last?.role !== "assistant" ||
        last.stopReason === "error" ||
        last.stopReason === "aborted"
      )
        return result("Workflow helper could not finish.", true);
      const text = last.content
        .flatMap((part) => (part.type === "text" ? [part.text.slice(0, resultLimit)] : []))
        .join("\n");
      state = "completed";
      return result(
        (text.slice(0, resultLimit) || "Helper finished without a text result.") +
          (text.length > resultLimit ? "\n[Result truncated]" : ""),
      );
    } catch {
      if (signal.aborted) state = "stopped";
      return result(
        signal.aborted ? "Workflow helper interrupted." : "Workflow helper could not finish.",
        true,
      );
    } finally {
      signal.removeEventListener("abort", abort);
      session?.dispose();
      if (started)
        this.context.emit({
          type: "helper",
          id,
          parentId,
          name: shipPlan ? "Ship Plan" : "Helper",
          state,
        });
    }
  }
}
