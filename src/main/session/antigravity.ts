import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import {
  ClientApp,
  type ClientConnection,
  type NewSessionResponse,
  type NewSessionRequest,
  type PromptResponse,
  type PromptRequest,
  type LoadSessionRequest,
  type LoadSessionResponse,
  ndJsonStream,
  PROTOCOL_VERSION,
  type RequestPermissionResponse,
} from "@agentclientprotocol/sdk";
import type { Connection } from "../../shared/session";
import { ask, findClient, startup } from "./client";
import {
  type ModelSession,
  type SessionAdapter,
  type SessionContext,
  SessionError,
  type SessionResume,
  type SessionSpec,
} from "./manager";

const unavailable = "Check your agy sign-in and update Antigravity to a version with agy acp.";
const lost = "Antigravity disconnected. Inspect the task before resuming.";
const noResume = "Antigravity cannot load this session. Inspect the original task.";
const selected = {
  backend: "antigravity",
  account: "agy-local",
  provider: "google",
  model: "default",
} as const;

async function connect(app: ClientApp, cwd: string) {
  const path = await findClient("agy");
  if (!path) throw new SessionError("Install Antigravity CLI (agy) and sign in, then refresh.");
  const child = spawn(path, ["acp"], { cwd, stdio: ["pipe", "pipe", "ignore"] });
  const connection = app.connect(
    ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    ),
  );
  child.once("error", () => connection.close());
  void connection.closed.then(() => {
    child.stdin.end();
    if (child.exitCode === null && !child.signalCode) {
      child.kill();
      const timer = setTimeout(() => child.kill("SIGKILL"), 2000).unref();
      child.once("exit", () => clearTimeout(timer));
    }
  });
  return connection;
}

async function initialize({ agent }: ClientConnection) {
  const result = await agent.request("initialize", {
    protocolVersion: PROTOCOL_VERSION,
    clientCapabilities: {},
    clientInfo: { name: "aetheris", version: "0.1.0" },
  });
  if (result.protocolVersion !== PROTOCOL_VERSION) throw new SessionError(unavailable);
  const caps = result.agentCapabilities;
  const auth = caps?.auth?.status ? await agent.request("auth/status", {}) : undefined;
  if (auth?.state === "unauthenticated")
    throw new SessionError("Sign in with agy and refresh connections.");
  return {
    resume: caps?.loadSession === true,
    verified: auth?.state === "authenticated" || auth?.state === "not_required",
  };
}

export class AntigravityAdapter implements SessionAdapter {
  readonly backend = "antigravity";
  constructor(private readonly launch = connect) {}

  async discover(): Promise<Connection> {
    let connection: ClientConnection | undefined;
    try {
      connection = await this.launch(new ClientApp(), "/");
      const { resume, verified } = await startup(initialize(connection), unavailable);
      return {
        backend: this.backend,
        options: [
          {
            ...selected,
            label: "Antigravity · agy default",
            roles: ["worker"],
            interventions: [],
            workflow: false,
            resume,
          },
        ],
        issue: verified ? undefined : "agy detected. Sign-in is checked when the session opens.",
      };
    } catch (error) {
      return {
        backend: this.backend,
        options: [],
        issue: error instanceof SessionError ? error.message : unavailable,
      };
    } finally {
      connection?.close();
    }
  }

  async open(
    spec: SessionSpec,
    context: SessionContext,
    resume?: SessionResume,
  ): Promise<ModelSession> {
    if (
      spec.role !== "worker" ||
      spec.workflow ||
      Object.entries(selected).some(([k, v]) => spec.selection[k as keyof typeof selected] !== v)
    )
      throw new SessionError("Choose an ordinary Antigravity worker with the local agy account.");
    if (resume && resume.backend !== "antigravity") throw new SessionError(noResume);
    let sessionId: string | undefined;
    const app = new ClientApp()
      .onNotification("session/update", ({ params }) => {
        if (!sessionId || params.sessionId !== sessionId) return;
        const u = params.update;
        if (u.sessionUpdate === "agent_message_chunk" && u.content.type === "text")
          context.emit({ type: "text", text: u.content.text });
        if (u.sessionUpdate !== "tool_call" && u.sessionUpdate !== "tool_call_update") return;
        if (u.title) context.emit({ type: "activity", text: u.title });
        const id = u.toolCallId;
        if (u.sessionUpdate === "tool_call")
          context.emit({ type: "action", id, detail: { kind: "tool", name: u.title } });
        // A call can be over in its first report, and a later one may bring no title.
        if (u.status === "completed" || u.status === "failed")
          context.emit({ type: "action-end", id, ...(u.status === "failed" && { failed: true }) });
      })
      .onRequest(
        "session/request_permission",
        async ({ params, signal }): Promise<RequestPermissionResponse> => {
          const cancelled = { outcome: { outcome: "cancelled" } } as const;
          if (!sessionId || params.sessionId !== sessionId) return cancelled;
          const { toolCall, options } = params;
          const allow = options.find((o) => o.kind === "allow_once");
          const deny = options.find((o) => o.kind === "reject_once");
          const detail = JSON.stringify({
            title: toolCall.title,
            input: toolCall.rawInput,
            locations: toolCall.locations,
            content: toolCall.content,
          });
          if (
            !allow ||
            new Set(options.map((o) => o.optionId)).size !== options.length ||
            detail === "{}" ||
            detail.length > 32000
          )
            return cancelled;
          const answer = await ask(context, signal, {
            kind: "permission",
            id: toolCall.toolCallId,
            revision: 1,
            tool: toolCall.name ?? toolCall.kind ?? "Antigravity tool",
            detail,
          });
          if (answer?.kind !== "permission") return cancelled;
          const option = answer.allow ? allow : deny;
          return option
            ? { outcome: { outcome: "selected", optionId: option.optionId } }
            : cancelled;
        },
      );
    let connection: ClientConnection | undefined;
    try {
      connection = await this.launch(app, spec.worktree);
      const { resume: canLoad } = await startup(initialize(connection), unavailable);
      context.signal.throwIfAborted();
      const { agent } = connection;
      const base = { cwd: spec.worktree, mcpServers: [] };
      if (resume) {
        if (!canLoad) throw new SessionError(noResume);
        // Suppress replayed updates and decisions while loading history.
        await startup(
          agent.request<LoadSessionResponse, LoadSessionRequest>("session/load", {
            ...base,
            sessionId: resume.sessionId,
          }),
          noResume,
        );
        sessionId = resume.sessionId;
      } else {
        const created = await startup(
          agent.request<NewSessionResponse, NewSessionRequest>("session/new", base),
          unavailable,
        );
        if (typeof created.sessionId !== "string" || !created.sessionId.trim())
          throw new SessionError(unavailable);
        sessionId = created.sessionId;
      }
      const id = sessionId;
      context.reference({ backend: "antigravity", sessionId: id });
      const active = connection;
      void active.closed.then(() => {
        if (!context.signal.aborted)
          context.emit({ type: "end", state: "interrupted", reason: lost });
      });
      return {
        async prompt(text) {
          try {
            const result = await agent.request<PromptResponse, PromptRequest>("session/prompt", {
              sessionId: id,
              prompt: [{ type: "text", text }],
            });
            if (result.stopReason !== "end_turn")
              throw new SessionError(
                "Antigravity stopped before completing the turn. Inspect the session.",
              );
          } catch (error) {
            if (context.signal.aborted) return;
            active.close();
            throw error instanceof SessionError ? error : new SessionError(lost);
          }
        },
        async stop() {
          try {
            await startup(agent.notify("session/cancel", { sessionId: id }), lost);
          } catch {
            /* Closing the dedicated process also stops a disconnected turn. */
          } finally {
            active.close();
          }
        },
        async close() {
          active.close();
        },
      };
    } catch (error) {
      connection?.close();
      throw error instanceof SessionError
        ? error
        : new SessionError(resume ? noResume : unavailable);
    }
  }
}
