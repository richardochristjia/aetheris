import { resolveCommands } from "../src/main/skills";
import type { SessionBackend } from "../src/shared/contracts";
import type { SessionAdapter, SessionContext, SessionSpec } from "../src/main/session/manager";

export type Scenario = (spec: SessionSpec, context: SessionContext, brief: string) => Promise<void>;

export async function working(spec: SessionSpec, context: SessionContext, text: string) {
  if (spec.role === "first-mate") {
    const { facts } = JSON.parse(text.slice(text.lastIndexOf("\n") + 1));
    context.emit({
      type: "text",
      text: JSON.stringify({ answer: facts.session, citations: ["session"] }),
    });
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
            roles: backend === "antigravity" ? ["worker"] : ["worker", "first-mate"],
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
