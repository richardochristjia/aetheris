import { type ReactNode, useEffect, useEffectEvent, useRef } from "react";
import { ageLabel, FOCUS_DIM, type StackItem, type Turn } from "./model";
import { type StackDisplay, useStackMotion } from "./useStackMotion";

export type CardView = "stack" | "list" | "conversation";
const VIEWS: { id: CardView; label: string }[] = [
  { id: "stack", label: "Stack" },
  { id: "list", label: "List" },
  { id: "conversation", label: "Conversation" },
];

/** Keep the active item mounted across view changes and non-destructive Close. */
export function CardStack({
  cards,
  current,
  view,
  display,
  turns,
  seen,
  now,
  asideCount,
  renderCard,
  dimmed,
  onCurrent,
  onView,
  onDisplay,
  onAside,
  onAsideAll,
  onRestore,
}: {
  /** What is on show, in order. Never empty. */
  cards: readonly StackItem[];
  current?: string;
  view: CardView;
  display: StackDisplay;
  turns: readonly Turn[];
  seen: ReadonlyMap<string, number>;
  now: number;
  asideCount: number;
  renderCard: (card: StackItem) => ReactNode;
  dimmed?: ReadonlySet<string>;
  onCurrent: (id: string) => void;
  onView: (view: CardView) => void;
  onDisplay: (id: string, mode: StackDisplay) => void;
  onAside: (id: string) => void;
  onAsideAll: () => void;
  onRestore: () => void;
}) {
  const index = Math.max(
    0,
    cards.findIndex((card) => card.id === current),
  );
  const card = cards[index];
  const entry = card.kind === "draft" || card.kind === "record";
  const expanded = display === "expanded";
  const closed = display === "closed";
  const { stack, capture } = useStackMotion(display);
  const body = useRef<HTMLDivElement>(null);
  const lastFocus = useRef<HTMLElement | null>(null);
  const busy = () => body.current?.querySelector('fieldset:disabled, [aria-busy="true"]');

  function toggleSize() {
    capture();
    onDisplay(card.id, expanded ? "compact" : "expanded");
  }

  function close() {
    if (busy()) return;
    const active = document.activeElement;
    lastFocus.current =
      active instanceof HTMLElement && stack.current?.contains(active) ? active : null;
    if (expanded) capture();
    onDisplay(card.id, "closed");
  }

  const onEscape = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.repeat)
      return;
    if (stack.current?.closest("[inert]") || document.querySelector("select:open")) return;
    if (expanded) toggleSize();
    else close();
  });
  useEffect(() => {
    window.addEventListener("keydown", onEscape);
    return () => window.removeEventListener("keydown", onEscape);
  }, []);

  // Never take focus for an incoming worker update while the stack is closed.
  const wasClosed = useRef(closed);
  // biome-ignore lint/correctness/useExhaustiveDependencies: move focus only when opening an entry or reopening the stack
  useEffect(() => {
    const reopening = wasClosed.current && !closed;
    wasClosed.current = closed;
    if (closed) return;
    if (reopening) {
      const target = lastFocus.current?.isConnected
        ? lastFocus.current
        : stack.current?.querySelector<HTMLElement>('[aria-selected="true"]');
      target?.focus({ preventScroll: true });
    } else if (entry && !stack.current?.contains(document.activeElement)) {
      body.current?.focus({ preventScroll: true });
    }
  }, [closed, card.id, entry]);

  return (
    <section
      ref={stack}
      className={view === "list" ? "hm-stack hm-list" : "hm-stack"}
      aria-label={view === "list" ? "Waiting cards" : "Cards"}
    >
      <div className="hm-stack-bar">
        <div role="tablist" aria-label="Card view" className="hm-tabs">
          {VIEWS.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={view === id}
              className="hm-tab"
              onClick={() => onView(id)}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="hm-pager">
          {view === "stack" && (
            <>
              <button
                type="button"
                className="hm-iconbtn"
                aria-label="Previous card"
                disabled={index === 0}
                onClick={() => onCurrent(cards[index - 1].id)}
              >
                ‹
              </button>
              <span>
                {index + 1} / {cards.length}
              </span>
              <button
                type="button"
                className="hm-iconbtn"
                aria-label="Next card"
                disabled={index >= cards.length - 1}
                onClick={() => onCurrent(cards[index + 1].id)}
              >
                ›
              </button>
            </>
          )}
          {view === "list" && (
            <button
              type="button"
              className="hm-iconbtn"
              aria-label="Put every card aside"
              onClick={onAsideAll}
            >
              –
            </button>
          )}
          <button
            type="button"
            className="hm-iconbtn"
            aria-label={expanded ? "Restore cards" : "Expand cards"}
            title={expanded ? "Restore cards" : "Expand cards"}
            onClick={toggleSize}
          >
            {expanded ? "⤡" : "⤢"}
          </button>
          <button
            type="button"
            className="hm-iconbtn"
            aria-label="Close cards"
            title="Close cards"
            onClick={close}
          >
            ×
          </button>
        </div>
      </div>
      {view === "list" && (
        <>
          <ul>
            {cards.map((row) => (
              <li key={row.id}>
                <button
                  type="button"
                  className="hm-list-row"
                  style={dimmed?.has(row.id) ? { opacity: FOCUS_DIM } : undefined}
                  onClick={() => {
                    onCurrent(row.id);
                    onView("stack");
                  }}
                >
                  <span className={`hm-list-word hm-word-${row.word}`}>{row.word}</span>
                  <span className="hm-list-key">{row.key}</span>
                  <span className="hm-list-title">{row.title}</span>
                  <span className="hm-list-age">{ageLabel(now - (seen.get(row.id) ?? now))}</span>
                </button>
              </li>
            ))}
          </ul>
          {asideCount > 0 && (
            <button type="button" className="hm-list-foot" onClick={onRestore}>
              Put aside · {asideCount}
            </button>
          )}
        </>
      )}
      {view === "conversation" && (
        <div className="hm-convo">
          {turns.length === 0 ? (
            <p className="hm-notice">Nothing asked yet. Ask Xenon below.</p>
          ) : (
            turns.map((turn) => (
              <div key={turn.id} className="hm-turn">
                <span className="hm-ask">{turn.ask}</span>
                <span className="hm-reply">{turn.reply ?? "Xenon is reading…"}</span>
              </div>
            ))
          )}
        </div>
      )}
      <div
        className={
          entry ? `hm-stack-card hm-stack-entry hm-entry-${card.kind} glass` : "hm-stack-card"
        }
        key={card.id}
        hidden={view !== "stack"}
        style={dimmed?.has(card.id) ? { opacity: FOCUS_DIM } : undefined}
        ref={body}
        tabIndex={entry ? -1 : undefined}
        role={entry ? "group" : undefined}
      >
        {renderCard(card)}
        <button
          type="button"
          className="hm-iconbtn hm-aside"
          aria-label={entry ? "Hide" : "Put aside"}
          onClick={() => {
            if (!busy()) onAside(card.id);
          }}
        >
          –
        </button>
      </div>
    </section>
  );
}
