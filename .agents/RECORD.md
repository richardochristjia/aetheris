# The Record

A curated list of factual, scoped statements asserting the application's **current** state. Authoritative for the present, never the future.

The planner consults this file before proposing a plan. If a feature **contradicts** an entry here, the contradiction is surfaced before the plan proceeds. If a feature **establishes a new high-level fact**, a verbatim entry is proposed for human approval as part of the plan. You may edit the RECORD, but only after presenting the changes to a human and getting human approval.

## Why This File Exists

A planner reads this file _instead of_ reading the code, so an entry earns its place only by being **expensive to re-derive** — a decision, a boundary, a user-visible behavior, or a fact whose only copy is scattered across several files.

If a reader could recover the fact from one grep or one file read, it does not belong here. Most things do not belong here. The list is expected to be short, and adding an entry is a claim that the fact is not already obvious from the code.

Deleting an entry is always safe; a planner that needs it will find it. A record that grows to mirror the codebase costs every future planner and goes stale within weeks.

## Format Rules

- **Factual.** Assert how things are _now_. Never future intent ("we will...", "should..."). Each entry is the current state of the application.
- **Durable.** Every entry must survive a routine change. Apply the **rename test**: if the codebase renamed this thing tomorrow — a config key, a crate, a type, an actor, an event, a schema version — would the entry be false? If yes, it is not a fact about the application; it is a fact about today's source tree. Delete it.
- **Scoped.** Name what each entry applies to — repo, app, frontend, or a named subsystem. An unscoped fact (e.g. "uses Fossil") is ambiguous: is that the repo, or the app's supported VCS list? Always disambiguate.
- **High-level.** One-liners (a few sentences at most). Capture decisions and facts a planner needs, not implementation minutiae.
- **Single tag.** Each entry carries exactly one subsystem tag as a `(tag)` prefix: `- (tools) The bash tool runs...`. One entry, one tag — this keeps tag usage a meaningful coverage metric (a tag growing large signals over-specification or a tag that should split). If you cannot decide between two tags for an entry, that is a signal to **re-evaluate the entry itself**, not to assign both. Use `(tag)` rather than `[tag]` to avoid colliding with markdown task-list (checkbox) syntax.
- **Tag subsystem scope.** It's not always obvious what tag to use for a given record entry. Pick based on existing tags or somewhat related subsystem. As particular tags start to become numerous, evaluate whether a new tag (subsystem) should be created based on the content of the tags. It's normal for subsystems to form after-the-fact so feel free to propose re-tagging of existing records.
- **Singular concept.** Each entry should be a single sentence and only concerned with a single concept. Prefer multiple entries versus combining many things into one.

## Templates

| Pattern     | Form                                                             | Example                                                                                             |
| ----------- | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| State       | `[Scope] currently [does X / is Y].`                             | "(TUI) The TUI's first screen at startup is the chat screen."                                       |
| Persistence | `[Scope] persists [what] to [where].`                            | "(sessions) Sessions persist to SQLite."                                                            |
| Flow        | `[Input/event] is handled by [actor/subsystem], which [action].` | "(tools) File edits route through the `edit` tool, which requires a unique match or `replace_all`." |
| Boundary    | `[Scope] is bounded by [constraint].`                            | "(projects) Project discovery walks ancestors until a VCS root or `$HOME`, whichever comes first."  |

## Absence

A missing record, or an un-recorded area, simply means the list has no entry there yet. Absence is not a constraint — it is an open question, and a feature that fills a gap may establish the first entry for that area (proposed for human approval as part of the plan).

## Editing

Entries are added or amended **only with human approval**.

---

- (desktop) Closing the desktop window leaves active local work running.
- (tasks) Each coding task runs in a dedicated Git worktree.
- (tasks) A read-only task's worker can only read files inside its own worktree.
- (tasks) Antigravity workers never run read-only tasks.
- (sessions) Each worker conversation is bound to its originating harness.
- (providers) Pi and Claude support First Mate and worker roles.
- (providers) Antigravity supports only the worker role.
- (briefing) First Mate answers questions from run evidence without execution tools.
- (home) Home presents decisions, progress and outcomes without terminal output.
- (workflow) Plan approval stays in the task’s original workflow.
- (workflow) Approve Plan owns the handoff to Ship Plan.
- (workflow) Pi and Claude editing workers support Forge when their workflow preflight passes.
- (workflow) An explicit Forge selection never silently starts an ordinary session.
- (briefing) First Mate answers Home questions from task facts and registered repository names without execution tools.
- (briefing) A First Mate work proposal starts only after the user confirms it.
- (briefing) A First Mate question that needs repository code starts a read-only task without confirmation.
- (repositories) Repositories are registered once and persisted to the task store.
- (repositories) First Mate receives registered repository names, never their paths.
- (tasks) Each task carries a key made of its repository's prefix and a per-repository number.
- (crew) Independent tasks are assigned the next crewmate in a fixed five-crewmate rotation.
- (tasks) Starting work from a read-only task's findings turns that task into an editing task that keeps its key, crewmate and worktree.
- (tasks) A read-only task turned into an editing task starts a new worker conversation with the user-confirmed brief.
- (home) A card reply is delivered to the waiting or finished task's own worker session.
- (delivery) Aetheris shows the delivery a task made and never merges branches itself.
- (settings) Project focus, crew labels and panel layout persist to the task store.
- (home) New task opens as a draft entry on top of Home's card stack.
- (home) A task's record opens as an entry on Home's card stack, and hiding it shows the entry behind.
- (settings) Settings stands in front of Home with the card stack hidden.
- (design) Form fields share one glass-well style, and every dropdown uses the customizable select's glass menu.
- (tasks) Aetheris flags two editing tasks in the same repository that change the same file while at least one of them is running.
- (delivery) Claude and Pi editing workers are told to merge the branch they target and rerun tests before they push or open a pull request.
- (home) Agent questions and plans show on Home's cards, not on Lavish pages.
- (sessions) Claude and Pi editing workers are told to ask questions and present plans through Aetheris, keeping Lavish for visual mocks.
- (home) A new waiting or finished card reopens a closed card stack and waits behind the open card.
- (home) Home's chat bar and stage stay centred whichever rails show.
- (settings) Manual Home card size is not persisted to the task store.
- (home) A manually resized Home card returns to its default size when another card is selected.
- (home) The main actions of an actionable Home card stay visible while its content scrolls.
- (home) Chat shares the card’s content area when the Home stack lacks room for a side-by-side thread.
- (home) An answered read-only question stays open until the user presses Finish task.
- (tasks) Each task's cards persist to the task store as masked text with the user's answers.
- (tasks) Close as done and Drop task end a task and keep its worktree.
- (tasks) Continue resumes an interrupted task's session with the user's reply as its next prompt, quoting a saved option or step question it answers.
- (home) A follow-up reply revises the task's existing answer card.
- (home) Home's chat line follows a question task until the crewmate answers.
- (briefing) First Mate passes the user's question to a read-only task without adding sub-questions.
- (home) Home cards display images explicitly attached by their worker rather than loading paths or URLs from reply text.
- (tasks) Worker image attachments are sourced from the task’s own worktree.
- (tasks) Aetheris retains each task’s latest successful image attachment set independently of the original files.
- (settings) Action permission preferences persist locally per registered repository.
- (tasks) Pi and Claude editing workers read, search and edit files inside their own worktree without asking, except when a call points at `.git` or Aetheris cannot be sure it stays inside.
- (tasks) Apart from the reads, searches and edits that Aetheris lets Pi and Claude run freely in their own worktree, editing workers ask before eligible tool actions unless the user allows all for that task or enables automatic approval for their repository.
- (home) The Read code recovery action sends the submitted question to a read-only crewmate in an explicitly chosen repository without another First Mate request.
- (settings) Aetheris persists one app-wide worker model preference for new editing tasks.
- (tasks) An unavailable configured worker default requires an explicit replacement before a new editing task starts.
- (home) Home cards render a worker's lettered text questions as a stepped option flow and send the picks as one labelled reply.
- (home) Home's plan card renders a plan's sections as Overview, Phases, Criteria, Tests and Decisions tabs.
- (home) A result card shows the worker's final report as Summary, Your call, Checks and Changes tabs.
- (delivery) Aetheris opens a pull request link only when it is an https link found in that task's final reply or reported by GitHub for a branch at the commit Aetheris holds as that task's work.
- (home) Approve plan and Decline send the words typed in the plan card's reply field to the worker.
- (home) A result card's delivery label and line totals come from Git rather than the worker's report.
- (home) Unsent drafts, open proposals and card replies persist to the task store.
- (home) Hiding a card does not end its task, although a merged task closes itself once it is off show.
- (home) A task waits on the user while it has an open decision, or a result, failure or cut-off turn whose card is not hidden.
- (home) Home's Done list covers tasks that ended in the last seven days.
- (home) Home's search reaches every task regardless of age.
- (tasks) A failed task keeps an open card with its latest failure cause until the user continues or ends it.
- (repositories) Each registered repository can store a working branch, which new tasks start from unless the user types another base.
- (delivery) Claude and Pi editing workers are told their task's target branch when it has one, and Antigravity workers are never told it.
- (tasks) A start from the working branch fetches it first and uses the last fetched commit when the remote cannot be reached, or the local branch when there is no remote or the branch was never pushed.
- (tasks) An ordinary editing task starts on its own named branch, while a Forge run names its own.
- (briefing) A task proposed by First Mate carries the user's own messages unmasked, while First Mate's model sees them masked.
- (tasks) Allowing all actions for a task lasts until its worker session ends.
- (desktop) The menu bar counts the tasks waiting on the user, and a click opens the oldest waiting card, or a task's record when none has a card.
- (desktop) The Dock icon bounces each time a task starts waiting on the user for something while Aetheris is not the active app.
- (home) A card's buttons and shortcuts do nothing for half a second after a new card or decision takes the front.
- (tasks) Stop ends a Claude or Pi worker's current turn and keeps its task open.
- (tasks) The task record's Session tab lists a Pi or Claude worker's commands and edits, and only the titles of an Antigravity worker's actions, with common credential shapes masked.
- (delivery) Aetheris looks for a task's merge with Git alone, on any Git host, by the task's commit or its changes in the branch it started from.
- (delivery) A pull request counts as checked only when GitHub reports it for a branch at the commit Aetheris holds as that task's work.
- (tasks) A merged task that has not failed closes itself once no turn or helper runs, no permission, plan or review is open, its last reply holds no lettered questions and does not end in "?", nothing is typed on its cards and the user is not looking at it.
- (tasks) When a merged task closes itself, its worktree moves to the Trash, ignored files included, unless Git reports uncommitted files or commits beyond the merge, or a lock, submodule, paused rebase or similar state.
