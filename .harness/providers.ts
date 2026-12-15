import { resolveCommands } from "../src/main/skills";
import type { SessionBackend } from "../src/shared/contracts";
import type { SessionAdapter, SessionContext, SessionSpec } from "../src/main/session/manager";

export type Scenario = (spec: SessionSpec, context: SessionContext, brief: string) => Promise<void>;

async function working(_spec: SessionSpec, context: SessionContext) {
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
            roles: ["worker"],
            resume: true,
            interventions: [],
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
      context.reference(
        resume ??
          (backend === "pi"
            ? { backend, sessionFile: `/fixture/${spec.taskId}.jsonl` }
            : { backend, sessionId: crypto.randomUUID() }),
      );
      return {
        prompt: (text) => scenario(spec, context, text),
        async close() {},
        async stop() {},
      };
    },
  };
}
