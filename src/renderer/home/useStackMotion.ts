import { useLayoutEffect, useRef } from "react";

function frame({ x, y, width, height }: DOMRect): Keyframe {
  return {
    position: "fixed",
    overflow: "clip",
    maxWidth: "none",
    left: `${x}px`,
    top: `${y}px`,
    width: `${width}px`,
    height: `${height}px`,
  };
}

// Keep the next block boundary in view as lines wrap at a different width.
function bookmark(element: HTMLElement) {
  const top = element.getBoundingClientRect().top;
  const block = Array.from(element.querySelectorAll(".answer-markdown > *")).find(
    (child) => child.getBoundingClientRect().top >= top,
  );
  const offset = () =>
    block ? block.getBoundingClientRect().top - element.getBoundingClientRect().top : 0;
  const before = offset();
  const { scrollTop, scrollLeft } = element;
  return () => {
    element.scrollLeft = scrollLeft;
    element.scrollTop = block && scrollTop ? element.scrollTop + offset() - before : scrollTop;
  };
}

export type StackDisplay = "closed" | "compact" | "expanded";

export function useStackMotion(display: StackDisplay) {
  const stack = useRef<HTMLElement>(null);
  const start = useRef<DOMRect | null>(null);
  const restore = useRef<(() => void)[]>([]);
  const compact = useRef(
    new WeakMap<HTMLElement, { top: number; left: number; restore: () => void }>(),
  );

  function capture() {
    const el = stack.current;
    if (!el) return;
    start.current = el.getBoundingClientRect();
    const readers = el.querySelectorAll<HTMLElement>(
      ".hm-frame-body, .hm-thread, .answer-table, .answer-markdown pre",
    );
    restore.current = Array.from(readers)
      .filter((reader) => reader.getClientRects().length > 0)
      .map((reader) => {
        // The larger viewport can clamp both axes. Reuse the original bookmark unless the reader moved.
        const saved = compact.current.get(reader);
        if (
          display === "expanded" &&
          saved?.top === reader.scrollTop &&
          saved.left === reader.scrollLeft
        ) {
          return saved.restore;
        }
        const restore = bookmark(reader);
        if (display === "expanded") return restore;
        return () => {
          restore();
          compact.current.set(reader, { top: reader.scrollTop, left: reader.scrollLeft, restore });
        };
      });
  }

  useLayoutEffect(() => {
    const el = stack.current;
    const from = start.current;
    start.current = null;
    if (!el || !from) return;
    if (display !== "expanded") compact.current = new WeakMap();
    const positions = restore.current;
    restore.current = [];
    const settle = () => {
      for (const restore of positions) restore();
    };
    settle();
    if (display === "closed" || window.matchMedia("(prefers-reduced-motion: reduce)").matches)
      return;
    const animation = el.animate([frame(from), frame(el.getBoundingClientRect())], {
      duration: 240,
      easing: "ease-out",
    });
    const finish = () => animation.finish();
    window.addEventListener("resize", finish, { once: true });
    animation.finished.then(
      () => {
        window.removeEventListener("resize", finish);
        settle();
      },
      () => {},
    );
    return () => {
      animation.cancel();
      window.removeEventListener("resize", finish);
    };
  }, [display]);

  // Closed -> compact has no FLIP source, so it gets its own entrance.
  const shown = useRef(display);
  useLayoutEffect(() => {
    const reopened = shown.current === "closed" && display === "compact";
    shown.current = display;
    if (!reopened || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    stack.current?.animate(
      [
        { opacity: 0, transform: "translateY(8px) scale(.98)" },
        { opacity: 1, transform: "none" },
      ],
      { duration: 260, easing: "cubic-bezier(.2,.8,.2,1)" },
    );
  }, [display]);

  return { stack, capture };
}
