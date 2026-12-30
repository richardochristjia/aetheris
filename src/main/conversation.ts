import { randomUUID } from "node:crypto";
import type { ConversationView, ReviewRequest } from "../shared/contracts";
import {
  type Answer,
  cardRef,
  type ImageAttachment,
  type Offer,
  type SessionEvent,
  type SessionKey,
} from "../shared/session";
import type { EvidenceBaseline } from "./evidence";
import { displayText } from "./masking";
import { LavishReview } from "./lavish";
import { SessionError, type SessionSpec, type WorkflowInvocation } from "./session/manager";

const textLimit = 64000;
const expired = "This request has expired or changed.";

function present(offer: Offer): Offer {
  switch (offer.kind) {
    case "question":
      return {
        ...offer,
        text: displayText(offer.text),
        options: offer.options?.map((o) => ({
          ...o,
          label: displayText(o.label),
          description: o.description && displayText(o.description),
          preview: o.preview && displayText(o.preview),
        })),
      };
    case "permission":
      return { ...offer, tool: displayText(offer.tool), detail: displayText(offer.detail) };
    case "plan":
      return { ...offer, text: displayText(offer.text) };
  }
}

type Chat = { id: string; revision: number; kind: "plan" | "question" | "session" };

// One in-memory window into the active run. Native requests remain owned by the adapter.
// A finished turn only creates an opportunity to reply; it never grants permission.
export class Conversation {
  private readonly native = new Map<string, Offer>();
  private readonly review?: LavishReview;
  private readonly approvePlan?: string;
  private readonly worktree?: string;
  private chat?: Chat;
  private text = "";
  private attachments?: ImageAttachment[];
  private truncated = false;
  private nextSegment = false;
  private serial = 0;
  private approved = false;
  // Words the worker already answered with, inside a turn that may still go on.
  private settled?: string;
  // Those of them that no card holds yet.
  private unsaved?: string;
  private gap = false;
  // The reply card that stays open while an unprompted turn runs.
  private holding?: Chat;
  private stopped = false;
  // Typed lines the worker has not taken yet, masked.
  private readonly lines = new Map<string, string>();

  constructor(
    readonly session: SessionKey,
    spec: SessionSpec,
    baseline: EvidenceBaseline | undefined,
    changed: () => void,
    // Stores an answer the turn went on from, with the line typed after it.
    private readonly said: (text: string, answer?: string) => void,
  ) {
    if (spec.role === "worker") this.worktree = spec.worktree;
    if (spec.role === "worker" && spec.workflow && baseline) {
      this.review = new LavishReview(spec.worktree, baseline, changed);
      this.approvePlan = spec.workflow.commands?.approvePlan;
    }
  }

  receive(data: SessionEvent["data"]) {
    switch (data.type) {
      case "text": {
        this.chat = undefined;
        if (this.nextSegment) this.drop();
        // Added with the next words, so a follow-up that says nothing changes no card.
        else if (this.gap) this.text += "\n\n";
        this.gap = false;
        const next = this.text + data.text;
        this.truncated ||= next.length > textLimit;
        this.text = next.slice(-textLimit);
        break;
      }
      case "answered": {
        // Without new words what was settled before still stands.
        if (this.nextSegment) break;
        const answer = this.answer();
        if (!answer) break;
        this.settled = this.unsaved = answer;
        this.gap = true;
        break;
      }
      case "turn-start": {
        // The words on the open card: the new turn's words join them.
        const shown = this.chat && this.view().text.trim();
        if (shown) {
          this.settled = shown;
          this.gap = true;
        }
        this.holding = this.chat?.kind === "session" ? this.chat : undefined;
        this.chat = undefined;
        this.stopped = false;
        break;
      }
      case "line": {
        if (data.state === "waiting") {
          this.lines.set(data.id, displayText(data.text));
          break;
        }
        const words = this.lines.get(data.id);
        this.lines.delete(data.id);
        // Without an answer before it the worker was still working.
        if (data.state === "taken" && this.settled) this.drop(words);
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
        // A held card keeps its images when the turn that nobody prompted brought none.
        this.attachments = data.attachments ?? (this.holding && this.attachments);
        this.stopped = !!data.stopped;
        this.unsaved = undefined;
        this.gap = false;
        if (this.native.size) {
          this.holding = undefined;
          return;
        }
        const held = this.holding;
        this.holding = undefined;
        // A stopped turn is a plain reply. So is one under a review, which owns the decision
        // until it expires.
        if (this.stopped || this.review?.pending || this.review?.needsInspection)
          return this.resume(held);
        const text = this.answer();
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
        if (kind === "session") this.resume(held);
        else this.chat = { id: randomUUID(), revision: ++this.serial, kind };
        break;
      }
    }
  }

  // Restored history has no actionable offer. The user can start a new turn.
  resume(held?: Chat) {
    this.chat = held ?? { id: randomUUID(), revision: ++this.serial, kind: "session" };
  }

  // The one place where answered words leave the current segment.
  private drop(words?: string) {
    if (this.settled) this.said(this.settled, words);
    this.settled = this.unsaved = undefined;
    this.text = "";
    this.truncated = false;
    this.nextSegment = false;
    this.gap = false;
  }

  // The final answer is the current text segment. After a tool call or an offer it is what the
  // turn had already answered, if anything.
  answer() {
    return displayText(this.nextSegment ? (this.settled ?? "") : this.text).trim();
  }

  /** The ref of the reply card that must stay open although the view does not list it. */
  get held() {
    return this.holding && cardRef(this.holding);
  }

  private get availableChat() {
    return this.review?.pending ? undefined : this.chat;
  }

  view(): ConversationView {
    const text = displayText(this.text);
    const offers = [...this.native.values()];
    const chat = this.availableChat;
    if (chat && chat.kind !== "session") offers.push({ ...chat, kind: chat.kind, text });
    return {
      session: this.session,
      ...(this.worktree && { worktree: this.worktree }),
      offers,
      // A pending request shows the worker's last words; the final answer is empty after an offer.
      text: this.attachments && !this.native.size ? this.answer() : text,
      ...(this.attachments && { attachments: this.attachments }),
      review: this.review?.ref,
      reply: chat?.kind === "session" ? { id: chat.id, revision: chat.revision } : undefined,
      ...(this.stopped && { stopped: true as const }),
      ...(this.lines.size && { lines: [...this.lines.values()] }),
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
    this.settled = this.unsaved = undefined;
    this.holding = undefined;
    this.gap = this.stopped = false;
    return text;
  }

  async openReview(ref: ReviewRequest["review"]) {
    if (!this.review) throw new SessionError("This review is unavailable.");
    return this.review.open(ref);
  }

  close() {
    // A turn that failed or was cut off must not take an answer it had already given.
    if (this.unsaved) this.said(this.unsaved);
    this.unsaved = undefined;
    this.review?.clear();
  }
}
