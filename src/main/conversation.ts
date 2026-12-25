import { randomUUID } from "node:crypto";
import type { ConversationView, ReviewRequest } from "../shared/contracts";
import type { Answer, ImageAttachment, Offer, SessionEvent, SessionKey } from "../shared/session";
import type { EvidenceBaseline } from "./evidence";
import { maskCredentialFields } from "./masking";
import { LavishReview } from "./lavish";
import { SessionError, type SessionSpec, type WorkflowInvocation } from "./session/manager";

const textLimit = 64000;
const expired = "This request has expired or changed.";

function display(text: string) {
  const safe = text
    .replace(
      /-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)/g,
      "[private key]",
    )
    .replace(/\b(?:sk-[\w-]{8,}|gh[pousr]_\w+|github_pat_\w+|Bearer\s+[\w.=-]+)/gi, "[credential]")
    .replace(
      /(?:^|[\s"'=])(?:~?\/[^\s"'\\]*)?\/(?:\.ssh|\.aws|\.claude\.json|auth\.json|\.env)(?:\/[^\s"'\\]*)?/g,
      "[private path]",
    );
  return maskCredentialFields(safe);
}

function present(offer: Offer): Offer {
  switch (offer.kind) {
    case "question":
      return {
        ...offer,
        text: display(offer.text),
        options: offer.options?.map((o) => ({
          ...o,
          label: display(o.label),
          description: o.description && display(o.description),
          preview: o.preview && display(o.preview),
        })),
      };
    case "permission":
      return { ...offer, tool: display(offer.tool), detail: display(offer.detail) };
    case "plan":
      return { ...offer, text: display(offer.text) };
  }
}

type Chat = { id: string; revision: number; kind: "plan" | "question" | "session" };

// One in-memory window into the active run. Native requests remain owned by the adapter.
// A finished turn only creates an opportunity to reply; it never grants permission.
export class Conversation {
  private readonly native = new Map<string, Offer>();
  private readonly review?: LavishReview;
  private readonly approvePlan?: string;
  private chat?: Chat;
  private text = "";
  private attachments?: ImageAttachment[];
  private truncated = false;
  private nextSegment = false;
  private serial = 0;
  private approved = false;

  constructor(
    readonly session: SessionKey,
    spec: SessionSpec,
    baseline: EvidenceBaseline | undefined,
    changed: () => void,
  ) {
    if (spec.role === "worker" && spec.workflow && baseline) {
      this.review = new LavishReview(spec.worktree, baseline, changed);
      this.approvePlan = spec.workflow.commands?.approvePlan;
    }
  }

  receive(data: SessionEvent["data"]) {
    switch (data.type) {
      case "text": {
        this.chat = undefined;
        if (this.nextSegment) {
          this.text = "";
          this.truncated = false;
          this.nextSegment = false;
        }
        const next = this.text + data.text;
        this.truncated ||= next.length > textLimit;
        this.text = next.slice(-textLimit);
        break;
      }
      case "approve-plan":
        this.approved = true;
        this.chat = undefined;
        this.review?.clear();
        break;
      case "activity":
        this.chat = undefined;
        this.nextSegment = true;
        break;
      case "offer":
        this.nextSegment = true;
        this.chat = undefined;
        this.native.set(data.offer.id, present(data.offer));
        break;
      case "expired":
        if (this.native.get(data.id)?.revision === data.revision) this.native.delete(data.id);
        break;
      case "review":
        this.nextSegment = true;
        if (this.review) {
          this.chat = undefined;
          void this.review.offer(data.file, data.url);
        }
        break;
      case "review-end":
        this.review?.clear(data.file);
        break;
      case "turn-end": {
        this.attachments = data.attachments;
        if (this.native.size) return;
        // A review owns the decision. Once it expires, only allow a new plain reply.
        if (this.review?.pending || this.review?.needsInspection) return this.resume();
        const text = this.nextSegment ? "" : this.text.trim();
        const plan =
          this.approvePlan &&
          !this.approved &&
          !this.truncated &&
          ["problem", "solution", "acceptance criteria"].every((heading) =>
            text.split("\n").some((line) =>
              line
                .replace(/^[#*\s]+/, "")
                .toLowerCase()
                .startsWith(heading),
            ),
          );
        const kind = plan
          ? "plan"
          : this.approvePlan && !this.truncated && text.endsWith("?")
            ? "question"
            : "session";
        this.chat = { id: randomUUID(), revision: ++this.serial, kind };
        break;
      }
    }
  }

  // Restored history has no actionable offer. The user can start a new turn.
  resume() {
    this.chat = { id: randomUUID(), revision: ++this.serial, kind: "session" };
  }

  // The final answer is the current text segment, empty after a tool call or an offer.
  answer() {
    return this.nextSegment ? "" : display(this.text).trim();
  }

  private get availableChat() {
    return this.review?.pending ? undefined : this.chat;
  }

  view(): ConversationView {
    const text = display(this.text);
    const offers = [...this.native.values()];
    const chat = this.availableChat;
    if (chat && chat.kind !== "session") offers.push({ ...chat, kind: chat.kind, text });
    return {
      session: this.session,
      offers,
      // A pending request shows the worker's last words; the final answer is empty after an offer.
      text: this.attachments && !this.native.size ? this.answer() : text,
      ...(this.attachments && { attachments: this.attachments }),
      review: this.review?.ref,
      reply: chat?.kind === "session" ? { id: chat.id, revision: chat.revision } : undefined,
      checkSession: chat?.kind === "session" || !!this.review?.needsInspection,
    };
  }

  // Consume before dispatch so a second click cannot send a second prompt.
  take(answer: Answer): string | WorkflowInvocation | undefined {
    const chat = this.availableChat;
    if (!chat || chat.id !== answer.id) {
      const offer = this.native.get(answer.id);
      if (!offer || offer.kind !== answer.kind || offer.revision !== answer.revision)
        throw new SessionError(expired);
      return;
    }
    if (answer.revision !== chat.revision) throw new SessionError(expired);
    let text: string | WorkflowInvocation;
    if (chat.kind === "plan" && answer.kind === "plan" && this.approvePlan && !this.approved) {
      this.approved = answer.approve;
      text = answer.approve
        ? { kind: "approvePlan", ...(answer.message && { note: answer.message }) }
        : answer.message
          ? `I do not approve this plan yet. Revise it and show it again: ${answer.message}`
          : "I do not approve this plan. Ask me what to revise.";
    } else if (answer.kind === "question") {
      if (answer.text.startsWith("/")) throw new SessionError("Reply in plain text.");
      text = answer.text;
    } else throw new SessionError(expired);
    this.chat = undefined;
    this.text = "";
    this.attachments = undefined;
    this.truncated = false;
    return text;
  }

  async openReview(ref: ReviewRequest["review"]) {
    if (!this.review) throw new SessionError("This review is unavailable.");
    return this.review.open(ref);
  }

  close() {
    this.review?.clear();
  }
}
