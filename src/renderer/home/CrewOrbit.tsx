import {
  Fragment,
  type RefObject,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { isRunning, type TaskSummary } from "../../shared/contracts";
import { Avatar } from "./Avatar";
import { CoreTile, type CoreState } from "./CoreTile";
import {
  briefTitle,
  CREW_NAMES,
  cardPlacement,
  crewLabel,
  crewName,
  crewState,
  depth,
  departures,
  fallMotion,
  type LabelMode,
  type LayoutCrew,
  layoutRings,
  nextSpeed,
  place,
  type Ring,
  type RingLayout,
  ringRadius,
  SCENE,
  SETTLED_T,
  SPARK_SECONDS,
  sceneScale,
  spawnMotion,
  spring,
  sparkDots,
  wantedOffset,
  wrapAngle,
} from "./model";
import { createOrbitLoop, type OrbitLoop } from "./orbit-loop";

const CREW_SIZE = 36;
const REDUCED = "(prefers-reduced-motion: reduce)";

interface Member {
  task: TaskSummary;
  /** Falling home: drawn until its fall ends, then removed. */
  leaving: boolean;
}

/** Elements of one crewmate that the frame writes to directly. */
interface Slot {
  wrap: RefObject<HTMLDivElement | null>;
  btn: RefObject<HTMLButtonElement | null>;
  lbl: RefObject<HTMLSpanElement | null>;
  /** Only mounted while the crewmate is hovered. */
  card: RefObject<HTMLDivElement | null>;
}

interface Frame {
  crew: readonly Member[];
  layout: RingLayout;
  /** Repository name that stays lit, or null. */
  focus: string | null;
  /** Called once when a leaving crewmate has finished falling. */
  gone: (id: string) => void;
}

interface Sim {
  T: number;
  speed: number;
  last: number;
  inStage: boolean;
  hover: string | null;
  radius: Map<string, number>;
  offset: Map<string, number>;
  born: Map<string, number>;
  left: Map<string, number>;
  gone: Set<string>;
  spark: { id: string; t: number } | null;
  nextSpark: number;
  sendUntil: number;
  ping: { id: string; t: number } | null;
}

interface Els {
  core: HTMLElement | null;
  sparks: HTMLElement[];
  guides: Map<string, HTMLElement>;
  tags: Map<string, HTMLElement>;
}

function newSim(): Sim {
  return {
    T: 0,
    speed: 1,
    last: 0,
    inStage: false,
    hover: null,
    radius: new Map(),
    offset: new Map(),
    born: new Map(),
    left: new Map(),
    gone: new Set(),
    spark: null,
    nextSpark: 1.2,
    sendUntil: 0,
    ping: null,
  };
}

function usePrefersReducedMotion() {
  return useSyncExternalStore(
    (notify) => {
      const query = window.matchMedia(REDUCED);
      query.addEventListener("change", notify);
      return () => query.removeEventListener("change", notify);
    },
    () => window.matchMedia(REDUCED).matches,
  );
}

const px = (n: number) => `${n.toFixed(1)}px`;

/** One frame, written straight to element styles: nothing here goes through React state. */
function paint(
  { frame, sim, slots, els }: { frame: Frame; sim: Sim; slots: Map<string, Slot>; els: Els },
  now: number,
  reduced: boolean,
) {
  const { crew, layout } = frame;
  const wall = now / 1000;
  const dt = reduced || !sim.last ? 0 : Math.min(0.05, (now - sim.last) / 1000);
  sim.last = now;
  if (reduced) {
    sim.T = SETTLED_T;
  } else {
    sim.speed = nextSpeed(sim.speed, { hovered: sim.hover !== null, inStage: sim.inStage }, dt);
    sim.T += dt * sim.speed;
  }
  // Reduced motion settles every spring at once.
  const step = reduced ? 1 : dt;
  const settle = Math.min(1, step * 3.2);

  const byId = new Map(crew.map((member) => [member.task.id, member]));
  for (const map of [sim.offset, sim.born, sim.left]) {
    for (const id of map.keys()) {
      if (!byId.has(id)) map.delete(id);
    }
  }
  for (const id of sim.gone) {
    if (!byId.has(id)) sim.gone.delete(id);
  }
  const hovered = sim.hover ? byId.get(sim.hover) : undefined;
  const lit = hovered?.task.repository ?? frame.focus;

  const pos = new Map<string, ReturnType<typeof place> & ReturnType<typeof depth>>();
  for (const ring of layout.rings) {
    const target = ringRadius(ring, ring.active.length);
    const r = spring(sim.radius.get(ring.id) ?? target, target, step);
    sim.radius.set(ring.id, r);
    const base = ring.phase + ring.speed * sim.T;
    ring.active.forEach((id, i) => {
      const want = wantedOffset(i, ring.active.length);
      const current = sim.offset.get(id) ?? want;
      sim.offset.set(id, current + wrapAngle(want - current) * settle);
    });
    for (const id of ring.members) {
      const p = place(ring, r, base + (sim.offset.get(id) ?? 0));
      pos.set(id, { ...p, ...depth(p.z, r) });
    }
    paintRing(ring, r, lit, els);
  }

  const screen = new Map<string, { x: number; y: number }>();
  for (const { task, leaving } of crew) {
    const P = pos.get(task.id);
    const slot = slots.get(task.id);
    const wrap = slot?.wrap.current;
    const btn = slot?.btn.current;
    if (!P || !slot || !wrap || !btn) continue;
    const born = sim.born.get(task.id) ?? (reduced ? -10 : wall);
    sim.born.set(task.id, born);
    let motion = spawnMotion(wall - born);
    if (leaving) {
      const since = sim.left.get(task.id) ?? wall;
      sim.left.set(task.id, since);
      motion = fallMotion(wall - since);
      if (motion.done && !sim.gone.has(task.id)) {
        sim.gone.add(task.id);
        frame.gone(task.id);
      }
    }
    const x = SCENE.cx + (P.x - SCENE.cx) * motion.reach;
    const y = SCENE.cy + (P.y - SCENE.cy) * motion.reach;
    let scale = P.scale * motion.scale;
    if (sim.ping?.id === task.id) {
      const k = (wall - sim.ping.t) / 0.4;
      if (k >= 0 && k < 1) scale *= 1 + 0.16 * Math.sin(k * Math.PI);
    }
    let alpha = P.alpha * motion.alpha;
    if (lit && task.repository !== lit) alpha *= 0.25;
    wrap.style.transform = `translate(${px(x)},${px(y)})`;
    wrap.style.zIndex = sim.hover === task.id ? "5000" : String(P.zIndex);
    btn.style.transform = `scale(${scale.toFixed(3)})`;
    btn.style.opacity = alpha.toFixed(3);
    const lbl = slot.lbl.current;
    if (lbl) {
      lbl.style.bottom = px((CREW_SIZE * scale) / 2 + 4);
      lbl.style.opacity = alpha.toFixed(3);
    }
    const card = slot.card.current;
    if (card) {
      const { dx, dy } = cardPlacement(x, (CREW_SIZE * scale) / 2);
      card.style.transform = `translate(${px(dx)},${px(dy)})`;
      card.style.opacity = "1";
    }
    screen.set(task.id, { x, y });
  }

  // Xenon's spark: no sparks under reduced motion.
  if (!reduced) {
    sim.nextSpark -= dt;
    if (!sim.spark && sim.nextSpark <= 0) {
      const live = crew.filter((member) => !member.leaving && screen.has(member.task.id));
      const pick = live[Math.floor(Math.random() * live.length)];
      if (pick) {
        sim.spark = { id: pick.task.id, t: wall };
        sim.sendUntil = wall + 0.9;
      }
      sim.nextSpark = 2.4 + Math.random() * 1.6;
    }
  }
  const dots = els.sparks;
  let dotsOn = false;
  if (sim.spark) {
    const to = screen.get(sim.spark.id);
    const progress = (wall - sim.spark.t) / SPARK_SECONDS;
    if (to && progress < 1) {
      dotsOn = true;
      sparkDots({ x: SCENE.cx, y: SCENE.cy - 6 }, to, progress).forEach((dot, i) => {
        const el = dots[i];
        if (!el) return;
        el.style.transform = `translate(${px(dot.x)},${px(dot.y)})`;
        el.style.opacity = dot.opacity.toFixed(2);
      });
    } else {
      if (to) sim.ping = { id: sim.spark.id, t: wall };
      sim.spark = null;
    }
  }
  if (!dotsOn) for (const el of dots) el.style.opacity = "0";
  els.core?.classList.toggle("hm-core-send", wall < sim.sendUntil);

  return crew.length > 0;
}

function paintRing(ring: Ring, r: number, lit: string | null | undefined, els: Els) {
  const guide = els.guides.get(ring.id);
  if (guide) {
    const w = 2 * r;
    const h = 2 * r * Math.cos(ring.tilt);
    guide.style.width = px(w);
    guide.style.height = px(h);
    guide.style.transform = `translate(${px(SCENE.cx - w / 2)},${px(SCENE.cy - h / 2)}) rotate(${((ring.orient * 180) / Math.PI).toFixed(2)}deg)`;
    const mine = lit != null && ring.repositories.includes(lit);
    guide.style.opacity = mine ? "1" : lit ? "0.15" : "0.45";
  }
  const tag = els.tags.get(ring.id);
  if (tag) {
    const left = ring.tag === "left";
    const p = place(ring, r, left ? Math.PI : 0);
    tag.style.transform = `translate(${px(p.x + (left ? -26 : 26))},${px(p.y)}) translate(${left ? "-100%" : "0"},-50%)`;
    tag.style.color = lit != null && ring.repositories.includes(lit) ? "#E8EDF6" : "#76829A";
  }
}

const SPARKS = ["lead", "mid", "tail"] as const;
const LEAVING = { status: "idle", word: "Idle" } as const;

function CrewMate({
  member,
  label,
  mono,
  hovered,
  slots,
  onHover,
  onOpen,
}: {
  member: Member;
  label: string | null;
  mono: boolean;
  hovered: boolean;
  slots: RefObject<Map<string, Slot>>;
  onHover: (id: string | null) => void;
  onOpen: (taskId: string) => void;
}) {
  const { task, leaving } = member;
  const slot = useRef<Slot>({
    wrap: { current: null },
    btn: { current: null },
    lbl: { current: null },
    card: { current: null },
  });
  useLayoutEffect(() => {
    const own = slot.current;
    slots.current.set(task.id, own);
    return () => {
      slots.current.delete(task.id);
    };
  }, [slots, task.id]);
  const { status, word } = leaving ? LEAVING : crewState(task);
  return (
    <div ref={slot.current.wrap} className="hm-crew">
      <button
        ref={slot.current.btn}
        type="button"
        className="hm-crew-btn"
        aria-label={crewName(task)}
        style={{ width: CREW_SIZE, height: CREW_SIZE, margin: -CREW_SIZE / 2, opacity: 0 }}
        onPointerEnter={() => onHover(task.id)}
        onPointerLeave={() => onHover(null)}
        onFocus={() => onHover(task.id)}
        onBlur={() => onHover(null)}
        onClick={() => onOpen(task.id)}
      >
        <Avatar agent={task.crew} status={status} size={CREW_SIZE} />
      </button>
      {label && (
        <span
          ref={slot.current.lbl}
          className={mono ? "hm-crew-lbl hm-mono" : "hm-crew-lbl"}
          style={{ opacity: 0 }}
        >
          {label}
        </span>
      )}
      {hovered && !leaving && (
        <div ref={slot.current.card} className="hm-crew-card" style={{ opacity: 0 }}>
          <span className="hm-crew-card-head">
            <span className="hm-mono">{task.key}</span>
            <span className={`hm-state hm-state-${status}`}>{word}</span>
          </span>
          <span className="hm-crew-card-title">{briefTitle(task.brief)}</span>
          <span className="hm-crew-card-meta">
            {CREW_NAMES[task.crew]} · {task.modelLabel}
          </span>
          <span className="hm-crew-card-repo">{task.repository}</span>
        </div>
      )}
    </div>
  );
}

export interface CrewOrbitProps {
  /** Newest first, as `list()` returns them. */
  tasks: readonly TaskSummary[];
  labels: LabelMode;
  /** Repository name kept lit while the others dim; null lights them all. */
  focus?: string | null;
  coreState?: CoreState;
  /** Xenon is unavailable. */
  dim?: boolean;
  onOpen: (taskId: string) => void;
}

export function CrewOrbit({
  tasks,
  labels,
  focus = null,
  coreState = "idle",
  dim = false,
  onOpen,
}: CrewOrbitProps) {
  const reduced = usePrefersReducedMotion();
  const [seen, setSeen] = useState(tasks);
  const [leaving, setLeaving] = useState<ReadonlyMap<string, TaskSummary>>(new Map());
  if (seen !== tasks) {
    setSeen(tasks);
    setLeaving(departures(seen, tasks, leaving));
  }
  const [hover, setHover] = useState<string | null>(null);
  const [scale, setScale] = useState(1);

  // Oldest first, so repositories rank by who started first and new crewmates join the end.
  const crew = useMemo<Member[]>(() => {
    const live = tasks
      .filter((task) => isRunning(task.state))
      .reverse()
      .map((task) => ({ task, leaving: false }));
    const falling = reduced ? [] : [...leaving.values()].map((task) => ({ task, leaving: true }));
    return [...live, ...falling.filter((m) => !live.some((l) => l.task.id === m.task.id))];
  }, [tasks, leaving, reduced]);
  const layout = useMemo(
    () =>
      layoutRings(
        crew.map<LayoutCrew>((m) => ({
          id: m.task.id,
          repository: m.task.repository,
          leaving: m.leaving,
        })),
      ),
    [crew],
  );
  const hoverId = crew.some((m) => m.task.id === hover) ? hover : null;
  const liveCount = crew.filter((m) => !m.leaving).length;

  const stage = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<HTMLDivElement>(null);
  const slots = useRef(new Map<string, Slot>());
  const sim = useRef(newSim());
  const frame = useRef<Frame>({
    crew: [],
    layout: { rings: [], ranked: [] },
    focus: null,
    gone: () => {},
  });
  const els = useRef<Els>({ core: null, sparks: [], guides: new Map(), tags: new Map() });
  const loop = useRef<OrbitLoop | null>(null);

  useLayoutEffect(() => {
    const stageEl = stage.current;
    const scene = sceneRef.current;
    if (!stageEl || !scene) return;
    els.current.core = scene.querySelector<HTMLElement>("[data-core]");
    els.current.sparks = [...scene.querySelectorAll<HTMLElement>("[data-spark]")];
    const query = window.matchMedia(REDUCED);
    const created = createOrbitLoop({
      raf: (callback) => window.requestAnimationFrame(callback),
      cancel: (handle) => window.cancelAnimationFrame(handle),
      now: () => performance.now(),
      isHidden: () => document.hidden,
      isReduced: () => query.matches,
      frame: (now) =>
        paint(
          { frame: frame.current, sim: sim.current, slots: slots.current, els: els.current },
          now,
          query.matches,
        ),
    });
    loop.current = created;
    const wake = () => created.wake();
    const enter = () => {
      sim.current.inStage = true;
    };
    const leave = () => {
      sim.current.inStage = false;
    };
    const resize = new ResizeObserver(([entry]) => {
      if (entry) setScale(sceneScale(entry.contentRect.width, entry.contentRect.height));
    });
    resize.observe(stageEl);
    stageEl.addEventListener("pointerenter", enter);
    stageEl.addEventListener("pointerleave", leave);
    document.addEventListener("visibilitychange", wake);
    return () => {
      created.stop();
      loop.current = null;
      resize.disconnect();
      stageEl.removeEventListener("pointerenter", enter);
      stageEl.removeEventListener("pointerleave", leave);
      document.removeEventListener("visibilitychange", wake);
    };
  }, []);

  // After every render (tasks, hover, scale, reduced motion): hand the frame its inputs and wake it.
  useLayoutEffect(() => {
    frame.current = {
      crew,
      layout,
      focus,
      gone: (id) =>
        setLeaving((current) => {
          const next = new Map(current);
          next.delete(id);
          return next;
        }),
    };
    sim.current.hover = hoverId;
    loop.current?.wake();
  });

  return (
    <div ref={stage} className="hm-stage">
      <div ref={sceneRef} className="hm-scene" style={{ transform: `scale(${scale})` }}>
        {layout.rings.map((ring) => (
          <Fragment key={ring.id}>
            <div
              ref={(el) => {
                if (el) els.current.guides.set(ring.id, el);
                else els.current.guides.delete(ring.id);
              }}
              className="hm-guide"
              data-testid="orbit-guide"
              data-ring={ring.id}
            />
            <div
              ref={(el) => {
                if (el) els.current.tags.set(ring.id, el);
                else els.current.tags.delete(ring.id);
              }}
              className="hm-tag"
              data-testid="orbit-tag"
              data-ring={ring.id}
            >
              {ring.repositories.join(" · ")}
            </div>
          </Fragment>
        ))}
        <div
          className="hm-core-slot"
          data-core=""
          style={{ left: SCENE.cx - 60, top: SCENE.cy - 60 }}
        >
          <CoreTile size={120} state={coreState} dim={dim} />
        </div>
        {crew.map((member) => (
          <CrewMate
            key={member.task.id}
            member={member}
            label={crewLabel({
              mode: labels,
              live: liveCount,
              rank: layout.ranked.indexOf(member.task.repository),
              key: member.task.key,
              model: member.task.modelLabel,
            })}
            mono={labels === "key"}
            hovered={hoverId === member.task.id}
            slots={slots}
            onHover={setHover}
            onOpen={onOpen}
          />
        ))}
        {SPARKS.map((id) => (
          <div key={id} className={`hm-spark hm-spark-${id}`} data-spark="" />
        ))}
      </div>
    </div>
  );
}
