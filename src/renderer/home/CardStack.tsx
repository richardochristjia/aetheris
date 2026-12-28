import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type SyntheticEvent,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { cardRef } from "../../shared/session";
import { ageLabel, FOCUS_DIM, type StackItem } from "./model";
import { type CardSize, clampCardSize } from "./panels";
import { type StackDisplay, useStackMotion } from "./useStackMotion";

export type CardView = "stack" | "list";
const icon = (...paths: string[]) => (
  <svg
    width="14"
    height="14"
    viewBox="0 0 14 14"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.4"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    {paths.map((d) => (
      <path key={d} d={d} />
    ))}
  </svg>
);
const ICONS = {
  chat: icon(
    "M2 3.5a1.5 1.5 0 0 1 1.5-1.5h7A1.5 1.5 0 0 1 12 3.5v5A1.5 1.5 0 0 1 10.5 10H6l-3 2.5V10h0A1.5 1.5 0 0 1 2 8.5z",
  ),
  expand: icon("M8.5 2H12v3.5M5.5 12H2V8.5M12 2 8 6M2 12l4-4"),
  restore: icon("M12 5.5H8.5V2M2 8.5h3.5V12M8.5 5.5 12 2M5.5 8.5 2 12"),
  aside: icon("M3 7h8"),
  close: icon("M3.5 3.5l7 7M10.5 3.5l-7 7"),
  prev: icon("M8.5 3.5 5 7l3.5 3.5"),
  next: icon("M5.5 3.5 9 7l-3.5 3.5"),
  grip: icon("M11 5 5 11M11 8.5 8.5 11"),
};
const STEP = 16;

const VIEWS: { id: CardView; label: string }[] = [
  { id: "stack", label: "Stack" },
  { id: "list", label: "List" },
];

/** True for half a second after `key` changes: a click meant for the card before must not land here. */
export function useFresh(key: string) {
  const [settled, setSettled] = useState<string>();
  useEffect(() => {
    const timer = setTimeout(() => setSettled(key), 500);
    return () => {
      clearTimeout(timer);
      setSettled(undefined);
    };
  }, [key]);
  return settled !== key;
}

/** What a card asks the user to decide: when it changes under the pointer, the guard starts again. */
function decisionOf(card: StackItem) {
  if (card.kind === "draft" || card.kind === "proposal") return;
  if (card.kind !== "record") return card.stamp;
  const { generation, conversation } = card.task ?? {};
  const reply = conversation?.reply;
  return [generation, conversation?.offers.map(cardRef), reply && cardRef(reply)];
}

/** Keep the active item mounted across view changes and non-destructive Close. */
export function CardStack({
  cards,
  current,
  sent,
  rev,
  searching,
  view,
  display,
  seen,
  autoOpened,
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
  /** Ids of the cards that read "Sent". */
  sent: { has(id: string): boolean };
  /** Changes when Settings closes. */
  rev: number;
  /** Search covers the cards. */
  searching: boolean;
  view: CardView;
  display: StackDisplay;
  seen: ReadonlyMap<string, number>;
  /** True when an arrival reopened the stack; the reopen then leaves focus alone. */
  autoOpened: { current: boolean };
  now: number;
  asideCount: number;
  renderCard: (card: StackItem, chat: boolean) => ReactNode;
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
  const [chatId, setChatId] = useState<string>();
  const chatCard = !entry && card.kind !== "proposal";
  const chat = chatCard && chatId === card.id;
  // The one switch of the half-second guard: the attribute, the CSS and the handlers follow it.
  const fresh = useFresh(
    JSON.stringify([view, closed, card.id, decisionOf(card), sent.has(card.id), rev, searching]),
  );
  function guard(event: SyntheticEvent, acts: boolean) {
    // React also sends events of portals here, such as the image viewer's.
    const { currentTarget, target } = event;
    if (!fresh || !acts || !(target instanceof Node) || !currentTarget.contains(target)) return;
    event.preventDefault();
    event.stopPropagation();
  }
  const behind = Math.min(2, cards.length - 1);
  const [bounds, setBounds] = useState<CardSize>({ width: Infinity, height: Infinity });
  const [sizing, setSizing] = useState<{ id: string; size?: CardSize; drag?: CardSize }>({
    id: card.id,
  });
  if (sizing.id !== card.id) setSizing({ id: card.id });
  const manual = sizing.id === card.id ? (sizing.drag ?? sizing.size) : undefined;
  const size = !expanded && manual ? clampCardSize(manual, bounds) : undefined;
  const sizedStyle: (CSSProperties & { "--hm-stack-height": string }) | undefined = size
    ? { width: size.width, maxWidth: "none", "--hm-stack-height": `${size.height}px` }
    : undefined;
  const body = useRef<HTMLDivElement>(null);
  const lastFocus = useRef<HTMLElement | null>(null);
  const busy = () => body.current?.querySelector('fieldset:disabled, [aria-busy="true"]');

  // Rail changes also change the room, without necessarily resizing the window.
  useLayoutEffect(() => {
    const slot = stack.current?.closest(".hm-card-slot");
    if (!slot) return;
    const measure = () => {
      const css = getComputedStyle(slot);
      const padding = (a: string, b: string) => Number.parseFloat(a) + Number.parseFloat(b);
      setBounds({
        width: Math.max(0, slot.clientWidth - padding(css.paddingLeft, css.paddingRight)),
        height: Math.max(0, slot.clientHeight - padding(css.paddingTop, css.paddingBottom)),
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(slot);
    return () => observer.disconnect();
  }, [stack]);

  /** Drag from an edge or the corner; the stack is centred, so a pointer moves its edge at half speed. */
  function startResize(event: ReactPointerEvent<HTMLElement>, wide: boolean, tall: boolean) {
    const rect = stack.current?.getBoundingClientRect();
    if (!rect || event.button !== 0) return;
    event.preventDefault();
    const target = event.currentTarget;
    target.setPointerCapture(event.pointerId);
    const from = { x: event.clientX, y: event.clientY };
    // Stays null on a bare click, so a click never pins the current size.
    let latest: CardSize | null = null;
    const move = (e: PointerEvent) => {
      if (e.pointerId !== event.pointerId || !target.isConnected) return;
      latest = clampCardSize(
        {
          width: wide ? rect.width + 2 * (e.clientX - from.x) : rect.width,
          height: tall ? rect.height + (e.clientY - from.y) : (size?.height ?? rect.height),
        },
        bounds,
      );
      const drag = latest;
      setSizing((current) => (current.id === card.id ? { ...current, drag } : current));
    };
    const end = (e: PointerEvent) => {
      if (e.pointerId !== event.pointerId) return;
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", end);
      target.removeEventListener("lostpointercapture", end);
      if (!target.isConnected) return;
      const finished = e.type === "pointerup" ? (latest ?? undefined) : undefined;
      setSizing((current) =>
        current.id === card.id ? { id: card.id, size: finished ?? current.size } : current,
      );
    };
    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", end);
    target.addEventListener("lostpointercapture", end);
  }

  function resizeKey(event: ReactKeyboardEvent) {
    const rect = stack.current?.getBoundingClientRect();
    const step = { ArrowRight: [1, 0], ArrowLeft: [-1, 0], ArrowDown: [0, 1], ArrowUp: [0, -1] }[
      event.key
    ];
    if (!rect || !step) return;
    event.preventDefault();
    setSizing({
      id: card.id,
      size: clampCardSize(
        {
          width: rect.width + step[0] * STEP,
          height: step[1] ? rect.height + step[1] * STEP : (size?.height ?? rect.height),
        },
        bounds,
      ),
    });
  }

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
    if (reopening && autoOpened.current) {
      autoOpened.current = false;
    } else if (reopening) {
      const target = lastFocus.current?.isConnected
        ? lastFocus.current
        : stack.current?.querySelector<HTMLElement>('[aria-selected="true"]');
      target?.focus({ preventScroll: true });
    } else if (entry && !stack.current?.contains(document.activeElement)) {
      // Focus in the message box stays there, also when an entry comes forward under it.
      if (!document.activeElement?.matches(".hm-input"))
        body.current?.focus({ preventScroll: true });
    }
  }, [closed, card.id, entry]);

  return (
    <section
      ref={stack}
      className={view === "list" ? "hm-stack hm-list" : "hm-stack"}
      style={sizedStyle}
      data-sized={size ? "" : undefined}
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
            <div className="hm-pagination">
              <button
                type="button"
                className="hm-iconbtn"
                aria-label="Previous card"
                disabled={index === 0}
                onClick={() => onCurrent(cards[index - 1].id)}
              >
                {ICONS.prev}
              </button>
              <span style={{ inlineSize: `${2 * Math.max(2, String(cards.length).length) + 3}ch` }}>
                {index + 1} / {cards.length}
              </span>
              <button
                type="button"
                className="hm-iconbtn"
                aria-label="Next card"
                disabled={index >= cards.length - 1}
                onClick={() => onCurrent(cards[index + 1].id)}
              >
                {ICONS.next}
              </button>
            </div>
          )}
          {view === "list" && (
            <button
              type="button"
              className="hm-iconbtn"
              aria-label="Put every card aside"
              onClick={onAsideAll}
            >
              {ICONS.aside}
            </button>
          )}
          <span className="hm-divider" aria-hidden />
          <button
            type="button"
            className="hm-iconbtn"
            aria-label="Close cards"
            title="Close cards"
            onClick={close}
          >
            {ICONS.close}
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
                  <span className={`hm-list-word hm-word-${row.word.replace(" ", "-")}`}>
                    {row.word}
                  </span>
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
      {view === "stack" && behind > 1 && <span className="hm-peek hm-peek-2" aria-hidden />}
      {view === "stack" && behind > 0 && <span className="hm-peek hm-peek-1" aria-hidden />}
      <div
        className={
          entry ? `hm-stack-card hm-stack-entry hm-entry-${card.kind} glass` : "hm-stack-card"
        }
        key={card.id}
        hidden={view !== "stack"}
        style={dimmed?.has(card.id) ? { opacity: FOCUS_DIM } : undefined}
        ref={body}
        tabIndex={-1}
        role={entry ? "group" : undefined}
        data-chat={chat || undefined}
        data-fresh={fresh || undefined}
        onClickCapture={(event) =>
          guard(event, event.target instanceof Element && !!event.target.closest("button"))
        }
        onSubmitCapture={(event) => guard(event, true)}
        onKeyDownCapture={(event) =>
          guard(
            event,
            event.key === "Enter" &&
              (event.metaKey || event.ctrlKey || event.target instanceof HTMLInputElement),
          )
        }
      >
        {renderCard(card, chat)}
        <div className="hm-item-tools">
          {chatCard && (
            <button
              type="button"
              className="hm-iconbtn"
              aria-label="Chat"
              title="Chat"
              aria-pressed={chat}
              onClick={() => setChatId(chat ? undefined : card.id)}
            >
              {ICONS.chat}
            </button>
          )}
          <button
            type="button"
            className="hm-iconbtn"
            aria-label={expanded ? "Restore cards" : "Expand cards"}
            title={expanded ? "Restore cards" : "Expand cards"}
            onClick={toggleSize}
          >
            {expanded ? ICONS.restore : ICONS.expand}
          </button>
          <button
            type="button"
            className="hm-iconbtn"
            aria-label={entry ? "Hide" : "Put aside"}
            title={entry ? "Hide" : "Put aside"}
            onClick={() => {
              if (!busy()) onAside(card.id);
            }}
          >
            {ICONS.aside}
          </button>
        </div>
      </div>
      {display === "compact" && (
        <>
          <div
            className="hm-resize hm-resize-e"
            key={`${card.id}-e`}
            aria-hidden
            onPointerDown={(e) => startResize(e, true, false)}
          />
          <div
            className="hm-resize hm-resize-s"
            key={`${card.id}-s`}
            aria-hidden
            onPointerDown={(e) => startResize(e, false, true)}
          />
          <button
            type="button"
            className="hm-resize hm-resize-se"
            key={`${card.id}-se`}
            aria-label="Resize cards"
            title="Drag to resize · double-click to reset"
            onPointerDown={(e) => startResize(e, true, true)}
            onDoubleClick={() => setSizing({ id: card.id })}
            onKeyDown={resizeKey}
          >
            {ICONS.grip}
          </button>
        </>
      )}
    </section>
  );
}
