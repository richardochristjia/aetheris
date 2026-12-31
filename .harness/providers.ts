import { appendFileSync } from "node:fs";
import { git } from "./fixture";
import { resolveCommands } from "../src/main/skills";
import type { SessionBackend } from "../src/shared/contracts";
import type { SessionAdapter, SessionContext, SessionSpec } from "../src/main/session/manager";

export type Scenario = (spec: SessionSpec, context: SessionContext, brief: string) => Promise<void>;

export const erfQuestion = "can u check the current recruit type options on ERF menu input fields?";
export const alternateWorker = {
  backend: "claude",
  model: "demo",
  account: "fixture-alternate-account-with-long-billing-identity-for-editing-tasks",
  provider: "offline",
} as const;
export const alternateWorkerLabel = `Offline fixture provider with extended display name · ${alternateWorker.account} · Demo model with extended display name`;

function taskReply(facts: Record<string, string>) {
  return { answer: facts.session, citations: ["session"] };
}

function homeReply(question: string, facts: Record<string, string>) {
  const names = facts.repositories.split(", ");
  if (/^what does this app do\?$/i.test(question)) {
    return {
      answer: "Checking the code.",
      citations: [],
      proposal: { repository: facts.focus ?? names[0], brief: question, mode: "question" },
    };
  }
  if (/\badd\b/i.test(question)) {
    const named = names.find((name) => question.toLowerCase().includes(name.toLowerCase()));
    const repository = named ?? facts.focus ?? names[0];
    return {
      answer: `I can start that in ${repository}.`,
      citations: [],
      proposal: {
        repository,
        // Like the real prompt asks: a long question gets a short summary, never a copy.
        brief: question.length > 300 ? `Add what the message asks in ${repository}.` : question,
        mode: /\bforge\b/i.test(question) ? "forge" : "ordinary",
      },
    };
  }
  const key = Object.keys(facts).find((k) => k !== "repositories" && k !== "focus");
  return { answer: `Reading ${key ?? "the registry"}.`, citations: [key ?? "repositories"] };
}

export async function working(spec: SessionSpec, context: SessionContext, text: string) {
  if (spec.role === "first-mate") {
    const { question, facts } = JSON.parse(text.slice(text.lastIndexOf("\n") + 1));
    // A Home turn carries the registered repositories; a per-task turn carries `session`.
    if (facts.repositories === undefined) {
      context.emit({ type: "text", text: JSON.stringify(taskReply(facts)) });
      return;
    }
    const trace = process.env.AETHERIS_FIXTURE_HOME_TRACE;
    if (trace) appendFileSync(trace, "first-mate\n");
    if (question === erfQuestion) {
      const repository =
        process.env.AETHERIS_FIXTURE_ERF_ROUTE === "unresolved"
          ? "unregistered fixture repository"
          : (facts.focus ?? facts.repositories.split(", ")[0]);
      const routed = {
        answer: "Checking [Recruit Type].",
        citations: ["AET-7"],
        proposal: { repository, brief: question, mode: "question" },
      };
      context.emit({ type: "text", text: `\`\`\`json\n${JSON.stringify(routed)}\n\`\`\`` });
      return;
    }
    context.emit({ type: "text", text: JSON.stringify(homeReply(question, facts)) });
    return;
  }
  if (spec.readOnly) {
    const answer = [
      "This fixture stores notes in notes.txt.",
      "## Note roles",
      "- **Reader** sees *published* notes.\n- Editors use `save` in [notes](src/notes.ts#L7).",
      "| Role | Can read | Can edit | Can share | Can archive | Can sync | Can import | Can export | Can review |\n|---|---|---|---|---|---|---|---|---|\n| Reader | Yes | No | No | No | Yes | No | No | Yes |",
      `\`\`\`text\n${"long-line ".repeat(24)}\n\`\`\``,
      '[unsafe](javascript:alert) ![preview](https://example.invalid/note.png) <img src="https://example.invalid/raw.png" onerror="document.title=1">',
      "password=fixture-secret",
      ...Array.from(
        { length: 32 },
        (_, i) => `Note ${i + 1}: the reader can inspect the current revision.`,
      ),
    ];
    context.emit({ type: "text", text: answer.join("\n\n") });
    return;
  }
  context.emit({ type: "text", text: "Reviewing the fixture." });
  await new Promise<void>((resolve) =>
    context.signal.addEventListener("abort", () => resolve(), { once: true }),
  );
}

export function offlineAdapter(
  backend: SessionBackend,
  scenario: Scenario = working,
): SessionAdapter {
  const workflow =
    process.env.AETHERIS_FIXTURE_NO_WORKFLOW !== "1" &&
    (backend === "claude" || (backend === "pi" && process.env.AETHERIS_FIXTURE_PI_FORGE === "1"));
  return {
    backend,
    async discover() {
      return {
        backend,
        options: [
          {
            backend,
            model: "demo",
            account: "fixture",
            provider: "offline",
            label: `Fixture · ${backend}`,
            roles:
              backend === "antigravity" || process.env.AETHERIS_FIXTURE_NO_FIRST_MATE === "1"
                ? ["worker"]
                : ["worker", "first-mate"],
            resume: true,
            interventions:
              backend === "pi" ? ["steer", "follow-up"] : backend === "claude" ? ["steer"] : [],
            workflow,
          },
          ...(backend === "claude" && process.env.AETHERIS_FIXTURE_ALTERNATE_WORKER === "1"
            ? [
                {
                  ...alternateWorker,
                  label: alternateWorkerLabel,
                  roles: ["worker" as const],
                  resume: true,
                  interventions: ["steer" as const],
                  workflow,
                },
              ]
            : []),
        ],
      };
    },
    preflightWorkflow: workflow
      ? async () => ({
          skillRoots: ["/fixture/skills/forge"],
          commands: resolveCommands(["fixture:forge", "fixture:approve-plan", "fixture:ship-plan"]),
        })
      : undefined,
    async open(spec, context, resume) {
      // The worktree's branch before the worker says anything.
      const branches = process.env.AETHERIS_FIXTURE_BRANCH_TRACE;
      if (branches && spec.role === "worker")
        appendFileSync(branches, `${git(spec.worktree, "branch", "--show-current")}\n`);
      if (spec.role === "worker")
        context.reference(
          resume ??
            (backend === "pi"
              ? { backend, sessionFile: `/fixture/${spec.taskId}.jsonl` }
              : { backend, sessionId: crypto.randomUUID() }),
        );
      return {
        prompt: (text) => scenario(spec, context, text),
        async intervene(action, text) {
          context.emit({ type: "text", text: `\n${action} received: ${text}` });
        },
        async close() {},
        async stop() {},
      };
    },
  };
}

/**
 * The same worker with a Stop that keeps its session, and with line events. For the app's fixture:
 * unit tests keep their scenarios as written, with no turn signal between.
 */
export function stoppableAdapter(backend: SessionBackend, scenario: Scenario): SessionAdapter {
  return {
    ...offlineAdapter(backend),
    async open(spec, context, resume) {
      let turn = new AbortController();
      let stopped = false;
      // Typed lines that a `[later]` mark keeps from being taken, for Stop to hand back.
      const waiting: string[] = [];
      const inTurn: Scenario = async (spec, context, text) => {
        // The next message after a Stop is answered, whatever the brief's scenario was; a [push]
        // one still delivers.
        if (stopped && !text.startsWith("/") && !text.includes("[push]")) {
          context.emit({ type: "text", text: `New reply received: ${text}` });
          return;
        }
        turn = new AbortController();
        const { signal } = turn;
        const over = new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        // A stopped scenario goes quiet, also one that waits for an answer.
        const live: SessionContext = {
          ...context,
          signal: AbortSignal.any([context.signal, signal]),
          emit: (data, eventId) => {
            if (!signal.aborted) context.emit(data, eventId);
          },
          request: async (offer) => (signal.aborted ? undefined : context.request(offer)),
        };
        await Promise.race([scenario(spec, live, text), over]);
      };
      const session = await offlineAdapter(backend, inTurn).open(spec, context, resume);
      return {
        ...session,
        async intervene(action, text, id) {
          if (text.includes("[later]")) {
            waiting.push(id);
            return;
          }
          context.emit({ type: "line", id, state: "taken" });
          await session.intervene?.(action, text, id);
        },
        async interrupt() {
          stopped = true;
          turn.abort();
          return waiting.splice(0);
        },
      };
    },
  };
}
