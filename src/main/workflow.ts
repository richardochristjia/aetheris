import type { WorkflowView } from "../shared/contracts";
import type { SessionEvent } from "../shared/session";
import { readEvidence, type EvidenceBaseline } from "./evidence";
import { verifyLocalBranch } from "./worktrees";

type Helper = Extract<SessionEvent["data"], { type: "helper" }>;
type Step = WorkflowView["steps"][number];
type Evidence = Pick<WorkflowView, "tier" | "loop" | "steps" | "delivery" | "issue">;

const unavailable = "Current workflow evidence is unavailable. Check the session.";
export const stepNames = [
  "Build",
  "Context pack",
  "Review",
  "Falsify",
  "Fix",
  "Simplify",
  "Spec check",
  "Verify",
  "Deliver",
  "Browser walkthrough",
  "CI status",
  "Report back",
];

function checkpointName(name: string) {
  const normalized = name.trim().toLowerCase();
  if (/^(push and merge-request link|delivery)$/.test(normalized)) return "Deliver";
  if (normalized === "fix, once") return "Fix";
  if (normalized === "simplify and deslop") return "Simplify";
  if (normalized.startsWith("review (")) return "Review";
  return stepNames.find((n) => n.toLowerCase() === normalized);
}

// Do not interpret a checkpoint's free-form outcome as another state or step.
function checkpoints(text: string) {
  const steps = new Map<string, Step>();
  let delivery: string | undefined;
  for (const section of text.replaceAll("\r", "").split(/^## /m).slice(1)) {
    const [title, state, result] = section.split("\n").map((line) => line.trim());
    const name = checkpointName(title);
    if (!name) continue;
    const status = state?.match(/^status: (done|skipped|failed)$/)?.[1];
    const outcome = result?.match(/^outcome: (.+)$/)?.[1];
    if (name === "Deliver") delivery = status === "done" ? outcome : undefined;
    steps.set(name, {
      name,
      status:
        outcome && (status === "done" || status === "failed" || status === "skipped")
          ? status
          : "incomplete",
    });
  }
  return { steps: [...steps.values()], delivery };
}

function tierMetadata(text: string) {
  const tier = /^TIER: (S|M|L)(?: \(user\))?\s*$/m.exec(text)?.[1];
  const loop = /^LOOP: (micro|simple|phased)(?: \(user\))?\s*$/m.exec(text)?.[1];
  const mode = /^DELIVERY: (pr|draft-pr|push|local)(?: \((?:config|user)\))?\s*$/m.exec(text)?.[1];
  if (
    (tier !== "S" && tier !== "M" && tier !== "L") ||
    (loop !== "micro" && loop !== "simple" && loop !== "phased") ||
    (mode !== "local" && mode !== "pr" && mode !== "draft-pr" && mode !== "push")
  )
    throw new Error("Invalid workflow metadata");
  return { tier, loop, mode } as const;
}

function currentEvidence(worktree: string, slug: string, baseline: EvidenceBaseline | undefined) {
  return async (file: string) => {
    const name = `.plans/${slug}/${file}.md`;
    const result = await readEvidence(worktree, name);
    if (baseline?.[name] === result.hash) throw new Error("Stale workflow file");
    return result.text;
  };
}

async function planMetadata(read: ReturnType<typeof currentEvidence>) {
  const [plan, tasks, tier] = await Promise.all([read("plan"), read("tasks"), read("tier")]);
  if (!plan.trim() || !/^- \[[ xX]\] .+/m.test(tasks)) throw new Error("Incomplete plan");
  return tierMetadata(tier);
}

export async function verifyShipPlanFolder(
  worktree: string,
  folder: string,
  baseline: EvidenceBaseline,
) {
  const slug = /^\.plans\/([\w-]{1,120})$/.exec(folder)?.[1];
  if (!slug || folder !== `.plans/${slug}`)
    throw new Error("Ship Plan requires a relative .plans/<task> folder.");
  const { loop } = await planMetadata(currentEvidence(worktree, slug, baseline));
  return { slug, loop };
}

// A named handoff is required before following a plan directory. Never discover
// a runner by scanning .plans, by matching assistant prose or by an idle turn.
export class WorkflowObserver {
  private readonly helpers = new Map<
    string,
    { runId?: string; nested: boolean; item: WorkflowView["helpers"][number] }
  >();
  private phase: WorkflowView["phase"];
  private evidence: Evidence = { steps: [] };
  private runner?: { id: string; slug: string };
  private timer?: NodeJS.Timeout;
  private closed = false;
  private reading?: Promise<void>;
  private conflict = false;

  constructor(
    private readonly worktree: string,
    private readonly base: string,
    private readonly baseline: EvidenceBaseline | undefined,
    private readonly changed: (view: WorkflowView) => void,
    private readonly previous?: WorkflowView,
  ) {
    this.phase = previous?.phase ?? (baseline ? "forge" : "ordinary");
    if (previous) {
      const { tier, loop, steps, delivery, issue } = previous;
      this.evidence = { tier, loop, steps, delivery, issue };
    }
  }

  receive(event: SessionEvent["data"]) {
    if (this.closed) return;
    if (event.type === "approve-plan" && this.phase === "forge") {
      this.phase = "approve-plan";
      this.publish();
    }
    if (event.type === "helper") this.observeHelper(event);
    if (event.type === "turn-end") this.endHelpers(event.stopped);
  }

  // An adapter holds its turn for every top-level helper, but it can drop one with no event. A
  // helper's own helper can outlive the turn, unless the user stopped it.
  private endHelpers(stopped?: true) {
    const over = [...this.helpers.values()].filter(
      ({ nested, item }) => item.state === "running" && (stopped || !nested),
    );
    if (!over.length) return;
    for (const { item } of over) item.state = stopped ? "stopped" : "completed";
    this.publish();
    if (over.some(({ item }) => item === this.helpers.get(this.runner?.id ?? "")?.item))
      void this.refresh();
  }

  private observeHelper(event: Helper) {
    const previous = this.helpers.get(event.id);
    if (event.state === "running") {
      if (previous && (!event.runId || (previous.runId && event.runId <= previous.runId))) return;
      const item = {
        id: previous?.item.id ?? (this.previous?.helpers.length ?? 0) + this.helpers.size + 1,
        parentId: event.parentId ? this.helpers.get(event.parentId)?.item.id : undefined,
        name: "Helper",
        state: event.state,
      };
      if (event.shipPlan && this.phase !== "ordinary" && !event.parentId) {
        if (
          this.previous?.phase === "ship-plan" ||
          (this.runner && (this.runner.id !== event.id || this.runner.slug !== event.shipPlan))
        ) {
          this.conflict = true;
        } else if (this.phase === "approve-plan" && /^[\w-]{1,120}$/.test(event.shipPlan)) {
          this.runner = { id: event.id, slug: event.shipPlan };
          this.phase = "ship-plan";
        }
      }
      if (this.runner?.id === event.id) {
        item.name = "Ship Plan";
        this.timer ??= setInterval(() => void this.refresh(), 1500);
        this.timer.unref();
      }
      // Not `item.parentId`, which is empty for a parent that was never seen.
      this.helpers.set(event.id, { runId: event.runId, nested: !!event.parentId, item });
    } else {
      if (!previous || previous.runId !== event.runId || previous.item.state !== "running") return;
      previous.item.state = event.state;
    }
    this.publish();
    if (this.runner?.id === event.id) void this.refresh();
  }

  private publish() {
    this.changed({
      phase: this.phase,
      helpers: [
        ...(this.previous?.helpers ?? []),
        ...Array.from(this.helpers.values(), ({ item }) => ({ ...item })),
      ],
      ...(this.previous?.phase === "ship-plan" ? { saved: true } : {}),
      ...this.evidence,
      ...(this.conflict
        ? { issue: "Multiple Ship Plan handoffs observed. Check the session." }
        : {}),
    });
  }

  private async inspect(slug: string): Promise<Evidence> {
    const read = currentEvidence(this.worktree, slug, this.baseline);
    const [{ tier, loop, mode }, state] = await Promise.all([
      planMetadata(read),
      read("run-state"),
    ]);
    const { steps, delivery } = checkpoints(state);
    const branch = mode === "local" && delivery?.match(/^branch ([^\s,]+), not pushed\.?$/)?.[1];
    const verified =
      branch && (await verifyLocalBranch(this.worktree, branch, this.base).catch(() => false));
    return {
      tier,
      loop,
      steps,
      delivery: { mode, status: verified ? "verified" : delivery ? "reported" : "planned" },
      issue:
        !steps.length || steps.some((s) => s.status === "incomplete") ? unavailable : undefined,
    };
  }

  private refresh() {
    if (!this.runner || this.closed) return;
    const finished = this.helpers.get(this.runner.id)?.item.state !== "running";
    // A terminal event supersedes a poll that started before the last checkpoint.
    if (finished) {
      clearInterval(this.timer);
      this.timer = undefined;
    } else if (this.reading) return;
    const read = this.inspect(this.runner.slug)
      .catch(() => ({ steps: [], issue: unavailable }))
      .then((result) => {
        if (this.reading !== read) return;
        this.reading = undefined;
        if (JSON.stringify(result) !== JSON.stringify(this.evidence)) {
          this.evidence = result;
          this.publish();
        }
      });
    this.reading = read;
  }

  close() {
    this.closed = true;
    clearInterval(this.timer);
    // Only a runner that actually ended can finish its final read after close.
    if (this.runner && this.helpers.get(this.runner.id)?.item.state === "running")
      this.reading = undefined;
    let changed = false;
    for (const { item } of this.helpers.values()) {
      if (item.state === "running") {
        item.state = "interrupted";
        changed = true;
      }
    }
    if (changed) this.publish();
    return this.reading;
  }
}
