import { resolveCommands } from "../src/main/skills";
import type { SessionBackend } from "../src/shared/contracts";
import type { SessionAdapter, SessionContext, SessionSpec } from "../src/main/session/manager";

export type Scenario = (spec: SessionSpec, context: SessionContext, brief: string) => Promise<void>;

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
        brief: question,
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
    const reply = facts.repositories === undefined ? taskReply(facts) : homeReply(question, facts);
    context.emit({ type: "text", text: JSON.stringify(reply) });
    return;
  }
  if (spec.readOnly) {
    context.emit({ type: "text", text: "This fixture stores notes in notes.txt." });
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
            interventions: backend === "pi" ? ["steer", "follow-up"] : [],
            workflow: backend === "claude",
          },
        ],
      };
    },
    preflightWorkflow:
      backend === "claude"
        ? async () => ({
            skillRoots: ["/fixture/skills/forge"],
            commands: resolveCommands([
              "fixture:forge",
              "fixture:approve-plan",
              "fixture:ship-plan",
            ]),
          })
        : undefined,
    async open(spec, context, resume) {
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
