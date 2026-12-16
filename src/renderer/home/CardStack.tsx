import { type KeyboardEvent, type ReactNode, useEffect, useRef } from "react";
import { ageLabel, FOCUS_DIM, type StackItem, type Turn } from "./model";

export type CardView = "stack" | "list" | "conversation";
const VIEWS: { id: CardView; label: string }[] = [
  { id: "stack", label: "Stack" },
  { id: "list", label: "List" },
  { id: "conversation", label: "Conversation" },
];

/**
 * The tabbed card frame: Stack (one card, pager), List (rows) and Conversation (the Home turns).
 * Bodies come from `renderCard`; this frame adds the pager, the tabs and "Put aside" to every card.
 */
export function CardStack({
  cards,
  current,
  view,
  turns,
  seen,
  now,
  asideCount,
  renderCard,
  dimmed,
  onCurrent,
  onView,
  onAside,
  onAsideAll,
  onRestore,
}: {
  /** What is on show, in order. Never empty. */
  cards: readonly StackItem[];
  /** The card the Stack shows; falls back to the first when it is not in `cards`. */
  current?: string;
  view: CardView;
  turns: readonly Turn[];
  /** When each card first appeared (epoch ms); read at render for the List ages. */
  seen: ReadonlyMap<string, number>;
  now: number;
  /** Cards put aside, for the List footer. */
  asideCount: number;
  renderCard: (card: StackItem) => ReactNode;
  /** Card ids of other repositories while a repository is focused. */
  dimmed?: ReadonlySet<string>;
  onCurrent: (id: string) => void;
  onView: (view: CardView) => void;
  onAside: (id: string) => void;
  onAsideAll: () => void;
  onRestore: () => void;
}) {
  const found = cards.findIndex((card) => card.id === current);
  const index = Math.max(0, found);
  const card = cards[index];
  const go = (step: number) => {
    const next = cards[index + step];
    if (next) onCurrent(next.id);
  };
  const entry = card?.kind === "draft" || card?.kind === "record";
  // A newly shown entry takes focus (unless a field in it already has it), so Escape reaches it.
  const entryRef = useRef<HTMLDivElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a change of the shown item moves focus
  useEffect(() => {
    const el = entryRef.current;
    if (el && !el.contains(document.activeElement)) el.focus({ preventScroll: true });
  }, [card?.id]);
  // Escape hides an entry unless it is closing a picker or a request is in flight.
  const hideOnEscape = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    if (
      document.querySelector("select:open") ||
      event.currentTarget.querySelector("fieldset:disabled")
    )
      return;
    onAside(card.id);
  };
  const tabs = (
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
  );

  if (view === "list") {
    return (
      <section className="hm-stack hm-list" aria-label="Waiting cards">
        <div className="hm-stack-bar">
          {tabs}
          <button
            type="button"
            className="hm-iconbtn"
            aria-label="Put every card aside"
            onClick={onAsideAll}
          >
            –
          </button>
        </div>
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
      </section>
    );
  }

  return (
    <section className="hm-stack" aria-label="Cards">
      <div className="hm-stack-bar">
        {tabs}
        {view === "stack" && (
          <div className="hm-pager">
            <button
              type="button"
              className="hm-iconbtn"
              aria-label="Previous card"
              disabled={index === 0}
              onClick={() => go(-1)}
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
              onClick={() => go(1)}
            >
              ›
            </button>
          </div>
        )}
      </div>
      {view === "conversation" ? (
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
      ) : (
        card && (
          // biome-ignore lint/a11y/noStaticElementInteractions: Escape hides the entry from anywhere inside it
          <div
            className={
              entry ? `hm-stack-card hm-stack-entry hm-entry-${card.kind} glass` : "hm-stack-card"
            }
            key={card.id}
            style={dimmed?.has(card.id) ? { opacity: FOCUS_DIM } : undefined}
            ref={entry ? entryRef : undefined}
            tabIndex={entry ? -1 : undefined}
            role={entry ? "group" : undefined}
            onKeyDown={entry ? hideOnEscape : undefined}
          >
            {renderCard(card)}
            <button
              type="button"
              className="hm-iconbtn hm-aside"
              aria-label={entry ? "Hide" : "Put aside"}
              onClick={() => {
                // Like Escape, hiding waits while a request is in flight.
                if (entryRef.current?.querySelector("fieldset:disabled")) return;
                onAside(card.id);
              }}
            >
              –
            </button>
          </div>
        )
      )}
    </section>
  );
}
