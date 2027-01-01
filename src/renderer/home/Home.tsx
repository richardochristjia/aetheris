import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { Repository, TaskSummary } from "../../shared/contracts";
import { cardKey } from "../../shared/session";
import type { SettingsSection } from "../Settings";
import { NewTaskForm } from "../NewTaskForm";
import { errorText, waitsOnUser } from "../task-labels";
import { TaskDetail } from "../TaskDetail";
import { ActivityPanel } from "./ActivityPanel";
import { Backdrop } from "./Backdrop";
import { CardBody } from "./CardBody";
import { CardStack, type CardView } from "./CardStack";
import { ChatBar } from "./ChatBar";
import { type CoreState, CoreTile } from "./CoreTile";
import { CrewOrbit } from "./CrewOrbit";
import {
  type CardDraft,
  type Drafts,
  draftValues,
  settleWords,
  type Unsent,
  type Words,
} from "./drafts";
import {
  type ActivityLine,
  activityFrom,
  countTasks,
  focusFirst,
  isDimmed,
  appendActivity,
  type Card,
  cardId,
  hideEntry,
  type NewTaskDraft,
  openDraft,
  preferredRepository,
  type Asked,
  openRecord,
  removeEntry,
  type StackEntry,
  type StackItem,
  stackItems,
  type LabelMode,
  cardsFrom,
  draftedLine,
  groupOf,
  groupTasks,
  isHidden,
  markSeen,
  pickArrival,
  nextKey,
  type Proposal,
  proposedRows,
  snapshotText,
  type ThreadEntry,
} from "./model";
import { type PanelId, type PanelsSetting, parseFocus, railPanels } from "./panels";
import { ProposalCard } from "./ProposalCard";
import { Search } from "./Search";
import { TasksPanel } from "./TasksPanel";
import { TopBar } from "./TopBar";
import type { StackDisplay } from "./useStackMotion";

/** Focus that fell to the page goes to the front card's element, or else to the message box. */
function restoreFocus(toCard: boolean) {
  const active = document.activeElement;
  if (active && active !== document.body && !active.matches(":disabled")) return;
  const find = (selector: string) => document.querySelector<HTMLElement>(selector);
  const target =
    (toCard && find(".hm-card-slot:not([inert]) .hm-stack-card:not([hidden])")) ||
    find(".hm-input:enabled") ||
    find(".hm-notice .hm-link");
  target?.focus({ preventScroll: true });
}

// How long "Sent · X is working" may stay once an answer went through.
const SENT_MS = 2000;

/** The Home screen. `tasks` is undefined while the first snapshot loads. */
export function Home({
  tasks,
  failed,
  labels,
  panels,
  onPanels,
  rev,
  onSettings,
  settingsOpen,
  showWaiting,
  onWaitingShown,
  saved,
  save,
}: {
  /** Newest first, as the store lists them. */
  tasks: TaskSummary[] | undefined;
  failed: boolean;
  labels: LabelMode;
  panels: PanelsSetting;
  onPanels: (panels: PanelsSetting) => void;
  /** Changes when Settings closes: the registry and model may have changed. */
  rev: number;
  onSettings: (section?: SettingsSection) => void;
  /** Settings covers Home. */
  settingsOpen: boolean;
  /** The menu-bar count was clicked: open the oldest waiting card. */
  showWaiting: boolean;
  onWaitingShown: () => void;
  /** The drafts stored when the window opened. */
  saved: Drafts;
  /** Stores every draft that changed. */
  save: (values: Record<string, unknown>) => void;
}) {
  const [searching, setSearching] = useState(false);
  const [repositories, setRepositories] = useState<Repository[]>([]);
  const [registryLoaded, setRegistryLoaded] = useState(false);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [thinking, setThinking] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [proposals, setProposals] = useState(saved.proposals);
  // The clock keeps an id unique across windows: the worker remembers which ones started.
  const proposalId = useRef(Math.max(Date.now(), ...saved.proposals.map((p) => p.id)));
  const [lines, setLines] = useState<ActivityLine[]>([]);
  const previous = useRef<TaskSummary[] | null>(null);
  const [turns, setTurns] = useState(saved.turns);
  const [ask, setAsk] = useState(saved.ask);
  // One state: a move from the unsent line to a card must not lose or double the words.
  const [words, setWords] = useState<Words>({ cards: saved.cards, unsent: {} });
  const cardDrafts = words.cards;
  const [sent, setSent] = useState<ReadonlyMap<string, { card: Card; index: number }>>(new Map());
  // The card the user asked for, and the one that was last on show.
  const [current, setCurrent] = useState<string>();
  const [held, setHeld] = useState<string>();
  const home = useRef<HTMLElement>(null);
  // The user was last on a card: focus that gets lost goes back there.
  const onCard = useRef(false);
  // The draft New task just opened: its Brief takes the cursor, once.
  const [briefFocus, setBriefFocus] = useState<string>();
  // New-task drafts and task records, in front of the cards.
  const [entries, setEntries] = useState<StackEntry[]>(saved.entries);
  const [view, setView] = useState<CardView>("stack");
  const [display, setDisplay] = useState<StackDisplay>("compact");
  const closed = display === "closed";
  const expanded = display === "expanded";
  const reopen = useRef<HTMLButtonElement>(null);
  // Set when an arrival reopened the stack, so CardStack leaves focus where it is. Cleared there.
  const autoOpened = useRef(false);
  const primed = useRef(false);
  const latest = useRef({ visible: [] as readonly { id: string }[], closed: false, loaded: false });
  const [thread, setThread] = useState<Readonly<Record<string, ThreadEntry[]>>>({});
  // When each card id first appeared, the first content stamp it carried, and the stamps already
  // copied into `thread`. Refs: they change only in the effect below and never drive a render.
  // Restored proposals are not arrivals: they would cover a restored New task draft.
  const seen = useRef(
    new Map(saved.proposals.map((p) => [cardId("xe", "proposal", p.id), Date.now()])),
  );
  const firstStamp = useRef(new Map<string, string>());
  const snapped = useRef(new Set<string>());
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());

  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const timer of pending) clearTimeout(timer);
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    window.aetheris
      .getSetting("focus")
      .then((stored) => !disposed && setFocusId(parseFocus(stored)))
      .catch(() => {});
    return () => {
      disposed = true;
    };
  }, []);

  const changeFocus = useCallback((id: string | null) => {
    setFocusId(id);
    window.aetheris.setSetting({ key: "focus", value: id }).catch(() => {});
  }, []);

  // A started task can add a registry entry or change its counts: reload on every change.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `rev` only forces a re-read
  useEffect(() => {
    let disposed = false;
    const load = () =>
      window.aetheris
        .listRepositories()
        .then((list) => {
          if (disposed) return;
          setRepositories(list);
          setRegistryLoaded(true);
        })
        .catch(() => {});
    load();
    const off = window.aetheris.onTasksChanged(load);
    return () => {
      disposed = true;
      off();
    };
  }, [rev]);

  // The first snapshot is a baseline: later ones add a line per change.
  useEffect(() => {
    if (!tasks) return;
    const added = activityFrom(previous.current, tasks, Date.now());
    previous.current = tasks;
    if (added.length) setLines((all) => appendActivity(all, added));
  }, [tasks]);

  const toggleRails = useCallback(() => {
    onPanels({ ...panels, railsHidden: !panels.railsHidden });
  }, [panels, onPanels]);

  const firstRun = registryLoaded && repositories.length === 0 && tasks?.length === 0 && !failed;
  const [registerError, setRegisterError] = useState<string>();
  const register = useCallback(() => {
    setRegisterError(undefined);
    window.aetheris
      .registerRepository()
      .then(() => window.aetheris.listRepositories())
      .then(setRepositories)
      // A refused folder is said by its own box; this is for what else can fail.
      .catch((reason) =>
        setRegisterError(errorText(reason, "Could not register the repository. Try again.")),
      );
  }, []);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (document.querySelector(".under-settings") || searching) return;
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.repeat || event.isComposing)
        return;
      const key = event.key.toLowerCase();
      const digit = !event.shiftKey && /^Digit([1-4])$/.exec(event.code)?.[1];
      const turn =
        event.shiftKey && { BracketLeft: "Previous card", BracketRight: "Next card" }[event.code];
      if (digit || turn || (event.shiftKey && key === "m")) {
        event.preventDefault();
        // Only a card on show that had its half second: not one that is covered or just arrived.
        const card = document.querySelector<HTMLElement>(
          ".hm-stack-card:not([hidden], [data-fresh])",
        );
        if (!card || card.closest("[inert]")) return;
        if (!document.activeElement?.matches(".hm-input")) onCard.current = true;
        if (turn) {
          document
            .querySelector<HTMLButtonElement>(`.hm-pagination [aria-label="${turn}"]`)
            ?.click();
        } else if (digit) {
          const buttons = [
            ...card.querySelectorAll<HTMLButtonElement>(
              ".hm-foot-actions button:not([data-unnumbered])",
            ),
          ];
          // 1 is the main button; without one it does nothing. The rest keep their order.
          const main = buttons.find((b) => b.classList.contains("hm-cbtn-primary"));
          [main, ...buttons.filter((b) => b !== main)][Number(digit) - 1]?.click();
        } else {
          card
            .querySelector<HTMLButtonElement>(
              '.hm-item-tools :is([aria-label="Put aside"], [aria-label="Hide"])',
            )
            ?.click();
        }
      } else if (event.shiftKey) {
        return;
      } else if (key === "k") {
        event.preventDefault();
        setSearching(true);
      } else if (key === ",") {
        event.preventDefault();
        onSettings();
      } else if (expanded) {
        return;
      } else if (key === "l") {
        event.preventDefault();
        document.querySelector<HTMLElement>(".hm-input")?.focus();
      } else if (key === "o" && firstRun) {
        event.preventDefault();
        register();
      } else if (key === ".") {
        event.preventDefault();
        toggleRails();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggleRails, firstRun, register, expanded, searching, onSettings]);

  const addProposal = useCallback(
    async (found: Omit<Proposal, "id" | "question">, question: string) => {
      const id = ++proposalId.current;
      setProposals((all) => [...all, { ...found, id, question }]);
      try {
        // The registry can change without a task change (a folder registered elsewhere): re-read it.
        const list = await window.aetheris.listRepositories();
        setRepositories(list);
        const repository = list.find((r) => r.id === found.repositoryId);
        if (repository) {
          const line = draftedLine(nextKey(repository), repository.name, id, Date.now());
          setLines((all) => appendActivity(all, [line]));
        }
      } catch {}
    },
    [],
  );

  const live = tasks && !failed ? tasks : undefined;

  // Before the paint: words that wait in the renderer die with the window.
  useLayoutEffect(() => {
    save(draftValues({ entries, proposals, turns, ask, cards: cardDrafts }));
  }, [save, entries, proposals, turns, ask, cardDrafts]);

  // A card can close without a send (Close as done, the record, expiry). Its words move to the
  // card that takes them, or go, or a later card with the same ref would show them.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a line that comes back moves too
  useEffect(() => {
    if (live) setWords((now) => settleWords(now, live));
  }, [live, words.unsent]);

  function draftOf(taskId: string, ref: string) {
    const key = cardKey(taskId, ref);
    return {
      draft: cardDrafts[key] ?? {},
      edit: (patch?: CardDraft) =>
        setWords(({ cards: { [key]: old, ...rest }, unsent }) => ({
          cards: patch ? { ...rest, [key]: { ...old, ...patch } } : rest,
          unsent,
        })),
    };
  }
  function unsentOf(taskId: string): Unsent {
    return {
      text: words.unsent[taskId] ?? "",
      edit: (next) =>
        setWords(({ cards, unsent }) => ({
          cards,
          unsent: { ...unsent, [taskId]: next(unsent[taskId] ?? "") },
        })),
    };
  }
  // A focus id that left the registry means no focus.
  const focusRepo = repositories.find((r) => r.id === focusId);
  const focus = focusRepo?.name ?? null;
  const perRepository = useMemo(() => {
    const map = new Map<string, ReturnType<typeof countTasks>>();
    for (const repository of repositories) {
      map.set(
        repository.name,
        countTasks((live ?? []).filter((t) => t.repository === repository.name)),
      );
    }
    return map;
  }, [repositories, live]);
  const elsewhere =
    focus === null
      ? 0
      : (live ?? []).filter((t) => t.repository !== focus && groupOf(t) === "waiting").length;
  const groups = useMemo(
    () =>
      groupTasks(live ?? [], Date.now()).map((g) => ({
        ...g,
        tasks: focusFirst(g.tasks, focus, (t) => t.repository),
      })),
    [live, focus],
  );
  const showRails = !panels.railsHidden && !firstRun;
  // A panel's scope is a repository id; one that left the registry means all repositories.
  const scoped = <T,>(id: PanelId, items: readonly T[], repository: (item: T) => string) => {
    const name = repositories.find((r) => r.id === panels.scope[id])?.name;
    return name === undefined ? [...items] : items.filter((item) => repository(item) === name);
  };
  const scopedGroups = groups
    .map((g) => ({ ...g, tasks: scoped("tasks", g.tasks, (t) => t.repository) }))
    .filter((g) => g.tasks.length > 0);
  const independentTasks = tasks?.filter((task) => !task.originTaskId).length ?? 0;
  const proposed = proposedRows(proposals, repositories, independentTasks);
  const drop = (id: number) => setProposals((all) => all.filter((p) => p.id !== id));
  // A proposal whose repository left the registry has nowhere to start.
  const offered = useMemo(
    () => proposals.filter((p) => repositories.some((r) => r.id === p.repositoryId)),
    [proposals, repositories],
  );
  // `seen` is read for ordering only: ids it lacks count as newest, which is what the effect makes true.
  const all = useMemo(() => cardsFrom(live ?? [], offered, seen.current), [live, offered]);
  const cardRepository = (card: Card) =>
    card.kind === "proposal"
      ? repositories.find((r) => r.id === card.proposal.repositoryId)?.name
      : card.task.repository;
  const visible = focusFirst(
    all.filter((card) => !isHidden(card)),
    focus,
    cardRepository,
  );
  // An answered card stays in place as "Sent" even after its snapshot stopped listing it.
  for (const { card, index } of sent.values()) {
    if (!visible.some((c) => c.id === card.id))
      visible.splice(Math.min(index, visible.length), 0, card);
  }
  latest.current = { visible, closed, loaded: !!live };
  const items = stackItems(entries, visible, live);
  const hasItems = items.length > 0;
  const shown = hasItems && !closed;
  // The card on show stays until the user moves or it leaves: an arrival waits behind it. Not
  // before both lists are here, or the first card would depend on which came first.
  let front = current;
  if (live && registryLoaded && hasItems) {
    const has = (id?: string) => id !== undefined && items.some((item) => item.id === id);
    if (has(current)) front = current;
    // A card asked for before it is there, such as one put aside: keep the one on show.
    else if (current !== undefined && current !== held) front = has(held) ? held : items[0].id;
    else {
      // A check-in becomes its result once the diff arrives.
      const result = current?.replace(":check-in:", ":result:");
      front = has(result) ? result : items[0].id;
      if (current !== front) setCurrent(front);
    }
    if (held !== front) setHeld(front);
  }
  // A failed refresh empties the cards: that is not the last card leaving.
  const emptied = !hasItems && !!live;
  useEffect(() => {
    if (!emptied) return;
    setDisplay("compact");
    setView("stack");
    setCurrent(undefined);
  }, [emptied]);
  useEffect(() => {
    if (hasItems && closed) reopen.current?.focus();
  }, [hasItems, closed]);
  // The task whose card or record is on show: a merged one stays open until the user leaves it.
  // As CardStack picks its card, which the list view and a closed stack do not show.
  const onShow =
    shown && view === "stack" && !settingsOpen
      ? (items.find((item) => item.id === front) ?? items[0])
      : undefined;
  const viewed =
    !onShow || onShow.kind === "draft" || onShow.kind === "proposal"
      ? null
      : onShow.kind === "record"
        ? onShow.taskId
        : onShow.task.id;
  useEffect(() => {
    window.aetheris.viewTask(viewed).catch(() => {});
  }, [viewed]);
  function open(taskId: string, from?: string, asked?: Asked) {
    const task = live?.find((t) => t.id === taskId);
    if (!task) return;
    if (closed) setDisplay("compact");
    setEntries(openRecord(entries, task, from, asked));
    setCurrent(`record:${taskId}`);
    setView("stack");
  }
  function newTask(draft?: NewTaskDraft) {
    if (closed) setDisplay("compact");
    const next = openDraft(entries, draft);
    const [opened] = next;
    // A blank draft opens on a repository; a choice it already holds stays.
    if (opened.kind === "draft" && !opened.draft?.brief && !opened.draft?.repositoryId) {
      const repositoryId = preferredRepository(repositories, focusRepo?.id, tasks ?? []);
      if (repositoryId)
        next[0] = {
          ...opened,
          draft: { brief: "", mode: "ordinary", ...opened.draft, repositoryId },
        };
    }
    setEntries(next);
    setBriefFocus(opened.id);
    setCurrent(opened.id);
    setView("stack");
  }
  // A card keeps the flag in the store; a proposal keeps its own.
  function setHidden(cards: readonly Card[], hidden: boolean) {
    const ids = new Set(cards.flatMap((c) => (c.kind === "proposal" ? [c.proposal.id] : [])));
    if (ids.size > 0) setProposals((all) => all.map((p) => (ids.has(p.id) ? { ...p, hidden } : p)));
    const stored = cards.flatMap((c) =>
      c.kind === "proposal" ? [] : [{ taskId: c.task.id, ref: c.ref }],
    );
    // One request takes 500 at most.
    for (let at = 0; at < stored.length; at += 500)
      window.aetheris.hideCards({ cards: stored.slice(at, at + 500), hidden }).catch(() => {});
  }
  const unhide = (cards: readonly Card[]) => setHidden(cards.filter(isHidden), false);
  // Hide: a draft keeps its brief behind the rest, a record is dropped, a card is put aside.
  function putAside(id: string) {
    const entry = entries.find((e) => e.id === id);
    if (entry) {
      setEntries(hideEntry(entries, id));
      const back = entry.kind === "record" && visible.some((c) => c.id === entry.from);
      setCurrent((now) => (now === id ? (back ? entry.from : undefined) : now));
    } else
      setHidden(
        all.filter((card) => card.id === id),
        true,
      );
  }
  const nodes: Record<PanelId, ReactNode> = {
    activity: lines.length > 0 && (
      <ActivityPanel
        key="activity"
        lines={focusFirst(
          scoped("activity", lines, (l) => l.repository),
          focus,
          (l) => l.repository,
        )}
        focus={focus}
      />
    ),
    tasks: (scopedGroups.length > 0 || proposed.length > 0) && (
      <TasksPanel
        key="tasks"
        groups={scopedGroups}
        proposed={proposed}
        onOpen={open}
        focus={focus}
      />
    ),
  };
  const side = (rail: "left" | "right") => railPanels(panels, rail).filter((id) => nodes[id]);
  const left = side("left");
  const right = side("right");
  const dimmed = new Set(all.filter((c) => isDimmed(focus, cardRepository(c))).map((c) => c.id));
  const asideCount = all.filter(isHidden).length;

  useEffect(() => {
    const now = Date.now();
    // The first snapshot is not an arrival: the stack is already open and in order.
    if (latest.current.loaded && primed.current) {
      const { visible: cards, closed } = latest.current;
      const arrival = pickArrival({ before: seen.current, cards, closed });
      if (arrival) {
        autoOpened.current = true;
        setDisplay("compact");
        setView("stack");
        setCurrent(arrival);
      }
    }
    if (latest.current.loaded) primed.current = true;
    markSeen(seen.current, all, now);
    const added: Record<string, ThreadEntry[]> = {};
    for (const card of all) {
      if (card.kind === "proposal") continue;
      if (!firstStamp.current.has(card.id)) firstStamp.current.set(card.id, card.stamp);
      const text = snapshotText(card);
      // A longer turn changes a reply's words under the same stamp.
      const said = card.kind === "check-in" || card.kind === "result" ? `|${text}` : "";
      const id = `${card.id}|${card.stamp}${said}`;
      if (snapped.current.has(id)) continue;
      snapped.current.add(id);
      const answer = card.kind === "check-in" && !!card.task.readOnly;
      if (text)
        added[card.task.id] = [...(added[card.task.id] ?? []), { id, who: "worker", text, answer }];
    }
    if (Object.keys(added).length === 0) return;
    setThread((before) => {
      const next = { ...before };
      for (const [taskId, entries] of Object.entries(added)) {
        next[taskId] = [...(next[taskId] ?? []), ...entries];
      }
      return next;
    });
  }, [all]);

  function markSent(card: Card, text?: string) {
    setSent((map) => new Map(map).set(card.id, { card, index: visible.indexOf(card) }));
    if (text && card.kind !== "proposal") {
      const entry: ThreadEntry = { id: `${card.id}|me|${Date.now()}`, who: "me", text };
      setThread((before) => ({
        ...before,
        [card.task.id]: [...(before[card.task.id] ?? []), entry],
      }));
    }
    const timer = setTimeout(() => {
      timers.current.delete(timer);
      setSent((map) => {
        const next = new Map(map);
        next.delete(card.id);
        return next;
      });
    }, SENT_MS);
    timers.current.add(timer);
  }

  // The task's waiting card comes to the front, even one put aside.
  function showCard(taskId: string) {
    const mine = all.filter((card) => card.kind !== "proposal" && card.task.id === taskId);
    if (mine.length === 0) return;
    unhide(mine);
    setDisplay("compact");
    setCurrent(mine[0].id);
    setView("stack");
  }
  // A click on the menu-bar count. It waits for both lists, so one made during loading is not lost.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once per click, on that render's cards
  useEffect(() => {
    if (!showWaiting || !live || !registryLoaded) return;
    onWaitingShown();
    setSearching(false);
    const waits = live.filter(waitsOnUser);
    // The card stored first; one not stored yet counts as newest.
    const [oldest] = all
      .flatMap((c) => (c.kind !== "proposal" && waits.includes(c.task) ? [c] : []))
      .sort((a, b) => (a.at ?? Number.MAX_VALUE) - (b.at ?? Number.MAX_VALUE));
    // No card, as for a Lavish review: the oldest task's record. The list is newest first.
    const last = waits.at(-1);
    if (oldest) showCard(oldest.task.id);
    else if (last) open(last.id);
  }, [showWaiting, live, registryLoaded]);
  const autoAllowed = (task: TaskSummary) =>
    repositories.find((r) => r.name === task.repository)?.actionPermissionMode === "auto-allow";
  // A crewmate opens its record, as its Tasks row does.
  const openCrew = (taskId: string) => open(taskId);

  function renderCard(card: StackItem, chat: boolean) {
    if (card.kind === "draft") {
      const { id } = card;
      return (
        <NewTaskForm
          key={id}
          id={id}
          draft={card.draft}
          onChange={(draft) =>
            setEntries((all) =>
              all.map((e) => (e.id === id && e.kind === "draft" ? { ...e, draft } : e)),
            )
          }
          close={() => setEntries((all) => removeEntry(all, id))}
          focusBrief={briefFocus === id}
          onFocused={() => setBriefFocus(undefined)}
        />
      );
    }
    if (card.kind === "record") {
      const { task } = card;
      if (!task) return null;
      const waits = all.some((c) => c.kind !== "proposal" && c.task.id === task.id);
      return (
        <TaskDetail
          task={task}
          onShowCard={waits ? () => showCard(task.id) : undefined}
          draftOf={(ref) => draftOf(task.id, ref)}
          unsent={unsentOf(task.id)}
          asked={card.asked}
          autoAllowed={autoAllowed(task)}
          onAutoAllow={() => onSettings("repositories")}
        />
      );
    }
    if (card.kind === "proposal") {
      const repository = repositories.find((r) => r.id === card.proposal.repositoryId);
      if (!repository) return null;
      return (
        <ProposalCard
          proposal={card.proposal}
          repository={repository}
          taskCount={independentTasks}
          rev={rev}
          onChange={(change) =>
            setProposals((all) =>
              all.map((p) => (p.id === card.proposal.id ? { ...p, ...change } : p)),
            )
          }
          onStarted={() => drop(card.proposal.id)}
          onMore={(draft) => {
            drop(card.proposal.id);
            newTask(draft);
          }}
          onDecline={() => drop(card.proposal.id)}
        />
      );
    }
    const first = firstStamp.current.get(card.id);
    return (
      <CardBody
        card={card}
        chat={chat}
        api={{
          ...draftOf(card.task.id, card.ref),
          sent: sent.has(card.id),
          revised: first !== undefined && first !== card.stamp,
          thread: thread[card.task.id] ?? [],
          answered: (text) => markSent(card, text),
          open: () => open(card.task.id, card.id),
          reviewChanges: () => open(card.task.id, card.id, { at: Date.now(), view: "Changes" }),
          autoAllow: () => onSettings("repositories"),
          autoAllowed: autoAllowed(card.task),
          draftFromFindings: newTask,
        }}
      />
    );
  }
  const coreState: CoreState = thinking ? "think" : "idle";

  // Focus must not fall to the page when what held it goes or is disabled: the card's element takes
  // it, else the message box. Never a button, so Enter cannot approve something unread. A mutation
  // observer, because a failed Start or Allow renders the card and not Home.
  useEffect(() => {
    const note = ({ target }: Event) => {
      // Settings covers Home: where the user was before it still counts.
      if (target instanceof Element && home.current?.contains(target))
        onCard.current = !!target.closest(".hm-stack-card");
    };
    const observer = new MutationObserver(() => {
      if (onCard.current) restoreFocus(true);
    });
    if (home.current)
      observer.observe(home.current, {
        subtree: true,
        childList: true,
        attributeFilter: ["disabled", "hidden", "inert"],
      });
    document.addEventListener("focusin", note);
    document.addEventListener("pointerdown", note);
    return () => {
      observer.disconnect();
      document.removeEventListener("focusin", note);
      document.removeEventListener("pointerdown", note);
    };
  }, []);
  // Settings took the focus with it. Not at launch, when `rev` is 0.
  useEffect(() => {
    if (rev > 0) restoreFocus(onCard.current);
  }, [rev]);

  return (
    <main className="hm-home" ref={home}>
      <Backdrop />
      <h1 className="hm-sr">Home</h1>
      {/* Outside `.hm-background`, which is inert while a card is expanded. */}
      {searching && (
        <Search
          tasks={live ?? []}
          onClose={() => setSearching(false)}
          onTask={open}
          onCard={(taskId) => open(taskId, undefined, { at: Date.now(), view: "Cards" })}
          onSettings={onSettings}
        />
      )}
      <div className="hm-background" inert={expanded}>
        <TopBar
          firstRun={firstRun}
          counts={countTasks(live ?? [])}
          repositories={repositories}
          perRepository={perRepository}
          focus={focusRepo?.id ?? null}
          elsewhere={elsewhere}
          onFocus={changeFocus}
          onSettings={() => onSettings()}
          onNewTask={live && !firstRun ? () => newTask() : undefined}
          onSearch={() => setSearching(true)}
          onShowPanels={
            panels.railsHidden && !firstRun
              ? () => {
                  toggleRails();
                  // The button leaves with the click: focus must not fall to the page.
                  requestAnimationFrame(() => restoreFocus(false));
                }
              : undefined
          }
        />
      </div>
      <div className="hm-body">
        {showRails && left.length > 0 && (
          <aside inert={expanded} className="hm-rail hm-rail-left" aria-label="Left rail">
            {left.map((id) => nodes[id])}
          </aside>
        )}
        <div className="hm-center">
          <div className="hm-stage-wrap">
            {failed ? (
              <p className="hm-status" role="alert">
                Could not load tasks. Restart Aetheris to reconnect.
              </p>
            ) : !tasks ? (
              <p className="hm-status" role="status">
                Loading tasks…
              </p>
            ) : firstRun && !shown ? (
              <div className="hm-firstrun">
                <CoreTile size={120} state={coreState} dim={unavailable} />
                <h2>What should the crew work on?</h2>
                <p>
                  Register a repository and Xenon can start work in it. Xenon only ever sees its
                  name, never its path.
                </p>
                <div className="hm-firstrun-actions">
                  <button type="button" className="hm-btn hm-btn-accent" onClick={register}>
                    Register a repository <span className="hm-mono">⌘O</span>
                  </button>
                  <button type="button" className="hm-btn" onClick={() => newTask()}>
                    New task by hand
                  </button>
                </div>
                {registerError && <p role="alert">{registerError}</p>}
              </div>
            ) : (
              <div
                className={shown ? "hm-stage-layer hm-stage-dim" : "hm-stage-layer"}
                inert={shown}
                aria-hidden={shown || undefined}
              >
                <CrewOrbit
                  tasks={tasks}
                  labels={labels}
                  focus={focus}
                  coreState={coreState}
                  dim={unavailable}
                  onOpen={openCrew}
                />
              </div>
            )}
            {!shown && (hasItems || asideCount > 0) && (
              <div className="hm-reopen">
                {hasItems && (
                  <button
                    type="button"
                    className="hm-cbtn"
                    ref={reopen}
                    onClick={() => setDisplay("compact")}
                  >
                    Reopen cards · {items.length}
                  </button>
                )}
                {asideCount > 0 && (
                  <button
                    type="button"
                    className="hm-list-foot hm-restore"
                    aria-label="Bring back cards put aside"
                    onClick={() => {
                      setDisplay("compact");
                      unhide(all);
                    }}
                  >
                    Put aside · {asideCount}
                  </button>
                )}
              </div>
            )}
            {hasItems && (
              <div className="hm-card-slot" data-display={display} inert={closed}>
                <CardStack
                  display={display}
                  onDisplay={(id, mode) => {
                    setCurrent(id);
                    setDisplay(mode);
                  }}
                  cards={items}
                  current={front}
                  sent={sent}
                  rev={rev}
                  searching={searching}
                  view={view}
                  seen={seen.current}
                  autoOpened={autoOpened}
                  now={Date.now()}
                  asideCount={asideCount}
                  renderCard={renderCard}
                  dimmed={dimmed}
                  onCurrent={setCurrent}
                  onView={setView}
                  onAside={putAside}
                  onAsideAll={() => setHidden(all, true)}
                  onRestore={() => unhide(all)}
                />
              </div>
            )}
          </div>
          {live && (
            <div className="hm-background" inert={expanded}>
              <ChatBar
                tasks={live}
                repositories={repositories}
                repositoryId={focusRepo?.id}
                turns={turns}
                question={ask}
                onQuestion={setAsk}
                onShowCard={showCard}
                onTurns={setTurns}
                onThinking={setThinking}
                onUnavailable={setUnavailable}
                onProposal={addProposal}
                onChooseModel={() => onSettings("models")}
                rev={rev}
                firstRun={firstRun}
              />
            </div>
          )}
        </div>
        {showRails && right.length > 0 && (
          <aside inert={expanded} className="hm-rail hm-rail-right" aria-label="Right rail">
            {right.map((id) => nodes[id])}
            {repositories.length > 0 && (
              <button
                type="button"
                className="hm-rail-link"
                onClick={() => onSettings("repositories")}
              >
                Repositories · {repositories.length}
              </button>
            )}
          </aside>
        )}
      </div>
    </main>
  );
}
