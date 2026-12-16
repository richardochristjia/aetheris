import type { ReactNode } from "react";
import { ageLabel, type Card, FOCUS_DIM, type Turn } from "./model";

export type CardView = "stack" | "list" | "conversation";
const VIEWS: { id: CardView; label: string }[] = [
  { id: "stack", label: "Stack" },
  { id: "list", label: "List" },
  { id: "conversation", label: "Conversation" },
];
const SHOWN_TURNS = 3;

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
  cards: readonly Card[];
  /** The card the Stack shows; falls back to the first when it is not in `cards`. */
  current?: string;
  view: CardView;
  turns: readonly Turn[];
  /** When each card first appeared (epoch ms); read at render for the List ages. */
  seen: ReadonlyMap<string, number>;
  now: number;
  /** Cards put aside, for the List footer. */
  asideCount: number;
  renderCard: (card: Card) => ReactNode;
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
            turns.slice(-SHOWN_TURNS).map((turn) => (
              <div key={turn.id} className="hm-turn">
                <span className="hm-ask">{turn.ask}</span>
                <span className="hm-reply">{turn.reply ?? "Xenon is reading…"}</span>
              </div>
            ))
          )}
        </div>
      ) : (
        card && (
          <div
            className="hm-stack-card"
            key={card.id}
            style={dimmed?.has(card.id) ? { opacity: FOCUS_DIM } : undefined}
          >
            {renderCard(card)}
            <button
              type="button"
              className="hm-iconbtn hm-aside"
              aria-label="Put aside"
              onClick={() => onAside(card.id)}
            >
              –
            </button>
          </div>
        )
      )}
    </section>
  );
}
