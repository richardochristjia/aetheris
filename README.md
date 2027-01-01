# Aetheris

A local macOS workspace for running coding tasks in separate Git worktrees. This repository runs independently from a source checkout you want to work on.

## Run locally

Use macOS with Git, Node.js 22.19 or newer and npm. Git 2.38 or newer is needed to notice squash and rebase merges. GitHub's `gh`, signed in, is optional and adds pull request status. From this directory, run:

```sh
npm ci
npm start
```

Installation downloads the locked dependencies and Electron binary. Launching rebuilds the unsigned development app. A graphical desktop is required for the app and the Playwright test.

| Command                | What it does                                                               |
| ---------------------- | -------------------------------------------------------------------------- |
| `npm run check`        | Type-checks application, tests and fixtures.                               |
| `npm test`             | Runs the offline unit and integration tests using Node and tsx.            |
| `npm run test:desktop` | Rebuilds and launches Electron with a disposable profile under Playwright. |
| `npm run build`        | Rebuilds the application in `dist/`.                                       |
| `npm run lint`         | Checks source, scripts and fixtures with Biome.                            |
| `npm run format`       | Formats those files and project configuration in place.                    |

Use the offline tests for development. They require no provider accounts or customer repositories. Keep desktop test names prefixed with `desktop:` in `tests/desktop.test.ts` so a regular test run can skip GUI work.

To start work, choose **New task**. It opens on the focused repository, the only one or the newest task's, with the cursor in **Brief**. Write the brief and choose the worker, account and model; the line beside **Start task** names what is still missing. **Workflow** appears on the draft and on First Mate's work proposals. Ordinary starts without plan review. Forge asks the worker for a plan; **Approve plan** is a separate decision. Aetheris never substitutes Ordinary for Forge or switches a selected account or model on refresh. If Forge or your choice is unavailable, choose a compatible worker or explicitly switch to Ordinary. A proposal's **More options** carries the brief, workflow and displayed worker into the draft.

**Where a task starts.** Each repository has a working branch, set under **Settings → Repositories**. It begins as the remote's default branch; clear the field to detect that again. A new task fetches that branch, starts from it and is told to deliver to it. The fetch updates only the remote copy of the branch, never your files or branches, asks for no password and gives up after 15 seconds; the card then says the task started from the last fetched commit. Commits you have not pushed are not in a new task. To start from your local branch, type `heads/<name>` (for example `heads/development`) as the base; a base you type is read locally, without a fetch, except the working branch's own name. An ordinary editing task starts on its own branch named after the brief, and a Forge run names its own. Antigravity workers are not told the target branch. The changed-file totals count only the task's own work, not teammates' commits the worker merged in.

**Registering a folder.** A folder that cannot be used says why. When it is not a Git repository, **Start Git Here** runs `git init`. An empty folder also gets an empty first commit; your files are never committed for you, so commit them before you start a task.

**Long requests.** The message box takes several lines (Shift+Enter) and up to 40,000 characters. A paste over 20 lines or 2,000 characters shows as a chip and is sent whole. When First Mate proposes work, the brief holds its short summary and then your messages word for word, including the two before in that chat, so anything you paste there, secrets included, reaches the worker and is stored. First Mate's own model sees links, paths, long names and credentials masked. A brief takes up to 130,000 characters.

On a read-only answer card, choose **Use findings** to open an editing draft without starting a worker. Add instructions above the findings, or edit the entire brief. The draft keeps the source repository and defaults to the investigation's pinned commit. It prefers the original worker, account and model. The base is locked to that commit. **Start task** turns the question task into an editing task in place: it keeps its key, crewmate and worktree, stops the read-only session and sends only the confirmed brief to a new session. The draft starts with the original question above the findings. There is no second task or card. Tasks already linked by an earlier version keep both rows.

At Forge start, Aetheris rechecks the workflow skills and records hashes of existing workflow files and review pages before invoking Forge. If a provider fails after the worktree is created, the failed task and worktree remain for inspection. A finished turn leaves the conversation open.

Home groups decisions, running tasks and results. Open a task for its **Workflow** checkpoints, the helper **Graph**, the live **Session**, its **Changes**, its saved **Cards** or **First Mate**. Review tool permissions separately from plan approvals. Pi and Claude workers read and edit files inside their own worktree without asking; commands, starting a helper, `.git` and any path or link that leads outside still ask. A permission card shows the command and the complete call, with invisible characters written as escapes, and says so when a credential or its path in the call is hidden. **Allow** covers that request; **Allow all for this task** covers every later permission of that task until its worker session ends, but not questions or plans. **Close as done** and **Drop task** ask for confirmation and keep the worktree. Press Escape to dismiss a task view.

A new card waits behind the one you have open; page to it when you are ready. For half a second after a card or its decision appears, clicks and Enter on it do nothing, so a press meant for the card before cannot approve something you have not read. Shortcuts (⌃ works in place of ⌘):

| Keys        | Does                                                                                                                     |
| ----------- | ------------------------------------------------------------------------------------------------------------------------ |
| ⌘1          | The open card's main button, such as Start, Approve plan or Allow                                                        |
| ⌘2 to ⌘4    | Its other buttons in order, such as Deny or Decline; Discard, Show the card, Stop, Close as done and Drop task have none |
| ⇧⌘[ and ⇧⌘] | Previous and next card                                                                                                   |
| ⇧⌘M         | Put the card aside, or hide a draft or task view                                                                         |
| ⌘L          | Go to the message box                                                                                                    |
| ⌘,          | Open Settings                                                                                                            |
| ⌘↵          | Start, from a proposal card                                                                                              |
| ⌘K, ⌘O, ⌘.  | Search, register a repository on first run, hide or show the side rails                                                  |

Hidden side rails stay hidden after a restart. **Show panels** at the top of Home brings them back, as does the **Side panels** switch under **Settings → Panels**.

Under **Settings → Repositories → Action permissions**, every repository defaults to **Ask each time**. Enable **Auto-allow** only for a repository you trust: shell commands can access files outside the checkout. Pi and Claude workers already read and edit inside their worktree without asking; with **Auto-allow**, Aetheris also approves every other eligible tool request from an editing worker, without showing a permission card. To stop asking for one task only, use **Allow all for this task** on its card. Provider restrictions, read-only tasks, First Mate, questions and Forge plan approvals are unchanged. The choice is saved locally for that repository. Changes apply to future requests, including in running and resumed tasks; they do not answer pending cards or stop commands already allowed.

Open **First Mate** in a task and choose a connected Pi or Claude model. **Ask First Mate** sends your question and a small snapshot of structured task facts, including pending decision types, observed checks and delivery status. Aetheris excludes the brief, paths, transcripts and permission details from those facts. Avoid pasting secrets into questions. Each answer uses an independent tool-free session and includes the cited facts as they were when you asked. To act on a decision, return to **Session**. All task views and controls remain available if First Mate is offline.

## While a task runs

**Live session.** A task's **Session** view lists what its worker and the worker's helpers do, newest first: each command and each edit as a small diff, with its state. Command output is never shown. The list holds the last 500 actions of each task in memory and starts empty after a restart; **Cards** keeps what was said. It never shows on a Home card. Antigravity workers list only the titles of their actions.

Credentials are masked before an action is stored, and a file that can hold them, such as `.env`, a key file or anything under `.ssh`, shows its name without contents. Masking knows common shapes: keys and tokens with known prefixes, AWS access key ids, the password in a URL, `Authorization` values and fields named password, token, secret, secret key or API key. Cards are masked the same way. An unusual secret, or one passed as a plain command argument, can still show.

**Typing.** While a Claude or Pi worker runs, **Message the worker** sends it a line without ending the turn. Claude reads it at its next step; a line typed as the turn ends gets its own answer before the task shows as waiting. Pi offers **Steer now**, which changes direction, and **Queue follow-up**. A line shows as **Waiting** until the worker takes it. A line cannot start with `/`. Antigravity cannot be typed to during a turn.

**Stop.** **Stop** ends a Claude or Pi turn and its helpers without asking, and keeps the task, its worktree and the worker's session. Lines still waiting go back to the reply box, and the card reads **Stopped by you**. A worker that does not stop within 10 seconds has its session ended; **Continue** picks it up. For Antigravity the button reads **Stop session** and always ends the session.

- Stop may leave commands that the worker started in the background running. When one ends, Claude can start a turn by itself, and the app shows it.
- After a Stop during Ship Plan with Pi, that session cannot launch Ship Plan again.
- A line still waiting when the worker crashes or hits its usage limit is lost. Text you had not sent yet moves to the card that offers **Continue**; closing the window while the worker still runs loses it.

## Changes, merges and cleanup

**Changes.** A task's **Changes** view, and the result card's Changes tab, list every changed file (the first 1,000). Both show the worktree's path. **Open in editor** asks for an app the first time and remembers it; change it under **Settings → Appearance → Editor**. **Copy path** copies the full path.

**Merges.** For an editing task that started from a branch, Aetheris looks in that branch for the task's own commit, or for its changes after a squash or rebase. It uses only Git, so GitHub, Gitea and local branches work alike. It looks at launch and every 5 minutes while the task is open. When the work has been pushed, this fetches the branch: only the remote copy in your repository changes, no password is asked and the fetch gives up after 15 seconds. A host that changes the content while merging, such as a conflict resolved in the browser, can hide a merge; **Close as done** stays.

**A merged task closes itself** a few seconds after nothing in it goes on: no running turn or helper, no open permission, question, plan or review, nothing typed on its cards, and you are not looking at its card or record. Until then it reads **merged into** the branch. A failed task stays open. So does one whose last reply ends in `?` or asks numbered questions with lettered options; a question worded otherwise does not hold it, and stays in **Cards**. Closing ends the worker's session, including anything it still runs in the background.

**The worktree goes to the Trash** after such a close, not after **Close as done** or **Drop task**. Ignored files such as `.env` go with it and can be recovered from there. It stays, and the task record says why, when it holds uncommitted or new files or commits beyond the merge, when it is locked, has submodules or other repositories with their own `.git` in it, files Git is told to skip, another worktree or a registered repository inside, commits on no branch or a paused rebase, merge, cherry-pick, revert or bisect, or when Git cannot check it or the Trash refuses. The branch stays in your repository. **Put Back** in the Finder restores the files, not Git's record of the worktree.

**Remove worktree**, in an ended task's Changes view, does the same on request, with the same checks, once every commit is pushed or merged. Afterwards the task cannot be continued.

**Pull requests.** For a repository whose remote (`origin`, else the first) is on github.com, `gh` is asked about the pushed branch at the task's commit when a turn ends and on each 5-minute pass. The result card then ticks **PR #57 open**, **draft** or **merged** (**closed** has no tick), with its checks and review. Without that answer, a pull request that the worker's report names reads **as stated** and has no tick. The report's commit and test counts always read as stated. A pull request from a fork usually has no tick, and Gitea pull requests are not looked up. GitHub never decides a merge.

## Architecture

- The Electron main process in `src/main/index.ts` owns windows, application lifecycle and trusted IPC endpoints, and reaches the Trash, the editor and the clipboard through `src/main/desktop.ts`. The local worker owns SQLite, Git worktrees and provider sessions.
- The sandboxed React renderer in `src/renderer/` loads local assets. It accesses task operations through the isolated preload in `src/preload/`. Keep credentials, filesystem authority and raw provider handles on the worker side.
- The build bundles the preload as CommonJS and the main process as ESM. Provider packages stay external so they can resolve their own resources. Desktop development requires the installed dependencies alongside `dist/`.

The desktop test builds a separate app under `dist/offline/` with the same UI and IPC. Its worker entry point in `.harness/worker.ts` uses only simulated adapters. The live worker entry point in `src/main/live.ts` has no fixture switch. Both call the same task runner. The offline build also swaps `src/main/desktop.ts` and `src/main/attention.ts` for stand-ins in `.harness/`, and reads GitHub's answer from a file, so tests reach no real Trash, editor, clipboard, menu bar, Dock or `gh`. SQLite retains the selected account reference, provider, model, generation, native session handle and last known state. The renderer receives task summaries and change notifications.

## Providers and recovery

Live workers require a configured Pi account or an authenticated local Claude or Antigravity client. A provider connection can incur usage charges. Keep credentials in the provider's own configuration. Use a disposable repository for the first live run.

For Pi, use the Pi CLI's `/login` command for your provider, including OpenAI Codex. The app uses the default Pi directory (`~/.pi/agent`, or `PI_CODING_AGENT_DIR` when set). For a second account, run `pi --agent-dir "$HOME/.pi/agent/accounts/work"` and sign in there. Choose a profile name of 1–48 letters, digits, underscores or hyphens. Refresh connections after sign-in. Aetheris lists chat models Pi reports as available for each stored account. Actual access depends on the provider. Environment-only keys are excluded.

Pi workers load the worktree's root `AGENTS.md` or `CLAUDE.md`. They read, search and edit inside their worktree without asking and request permission before every other coding tool call. In **Ask each time**, review each such command and path before allowing it, or choose **Allow all for this task**. A worktree isolates Git changes but does not sandbox shell commands. Pi supports Forge when its trusted workflow skills pass preflight. Its workflow helpers use fresh context, the task's account and model, and the same permission policy as the editing worker. Before approval, helpers can only research. Pi First Mate uses a separate in-memory conversation without tools or project files.

For Claude, install Claude Code, use `/login` there and refresh connections. Aetheris uses the installed executable with the Agent SDK and its reported models. Claude workers read, search and edit inside their worktree without asking; their other requests for coding tools go to the current conversation, where **Allow all for this task** is offered too. Workflow tasks stage a private plugin containing the selected skill directories and supporting files. Project settings and MCP servers are excluded. First Mate uses a separate tool-free query with persistence and file mentions disabled. Resuming requires the original worktree and Claude transcript.

For the Forge workflow, keep your trusted skill installation in `~/.agents/skills`. The worker checks the selected directories and support files listed in `src/main/skills.ts`, including tier selection, the three task loops, review and verification. It probes the isolated Claude plugin and checks the explicit skill set used by embedded Pi without submitting a prompt. Restore missing resources and refresh connections if the workflow is unavailable. Ordinary tasks do not require workflow skills.

Approve a plan in its originating conversation. Aetheris sends the discovered Approve Plan command for a chat plan and leaves the Ship Plan launch to that workflow. A helper launch must identify a plan folder in the current worktree before Aetheris reads its checkpoints. Claude can run background helpers. Pi waits for each helper, serializes editing, and cancels its helpers when the task stops; its Ship Plan helpers inherit the task model rather than choosing one per step. Old or incomplete evidence requires inspection. A local delivery is verified only when the reported branch is checked out at a commit strictly ahead of the pinned task base. In the Workflow view a remote delivery remains a report from the runner.

For Antigravity, install and sign in to `agy` with ACP support. Aetheris launches `agy acp` over stdio with the client's own default model. Only ordinary worker sessions are supported. It cannot be typed to during a turn. Sign-in is checked at launch when the client cannot report it in advance. Antigravity gets no free reads or edits. **Allow** approves one call only; **Allow all for this task** and Auto-allow apply to it too. Resume depends on the client advertising `session/load`.

The app checks absolute PATH entries, `~/.local/bin`, standard Homebrew locations and user NVM installations. If a client is missing from a Dock launch, make it available in one of those locations and refresh connections. The offline tests use an SDK stream double for Claude and an in-memory ACP agent for Antigravity. Live sign-in, provider entitlements and client behavior still require a manual check.

Closing the last window leaves work running and hides Aetheris. Click the Dock icon to reopen it. While tasks wait on you, the menu bar shows their number as `Xe 2`, and a click on it opens the oldest waiting card, also when the window is closed. When a task's card arrives while Aetheris is not in front, the Dock icon bounces once. Nothing bounces at launch, and Xenon's proposals neither count nor bounce. A second launch with the same profile reopens the existing window. Full quit asks before interrupting active tasks. On restart, Aetheris marks orphaned tasks and helpers interrupted. Saved checkpoints and delivery remain historical observations. Old decisions expire.

To continue an interrupted, stopped or failed task, open **Session**, write what the worker should do next and choose **Continue**. Aetheris checks the original worktree, account, model, workflow capabilities and saved session reference, then sends your words as a new turn. Earlier prompts and approvals are not resent. If history is missing or the provider cannot resume, the worktree and saved progress remain available. Restore the original client or account before retrying. Aetheris never starts a replacement conversation automatically.

Check `git worktree list` in the original repository to locate saved work, then `git -C "/path/to/worktree" status` to inspect edits. Before removing a worktree by hand, preserve uncommitted changes, untracked files and ignored files you still need. Avoid deleting the app's data directory during recovery.

**Upgrading.** This version moves the task database to version 12, which an older Aetheris cannot open. At its first launch, open tasks whose work was merged by a squash or rebase close themselves and their clean worktrees go to the Trash. A task merged by a merge commit or fast-forward does the same only if that merge was not yet fetched; otherwise it stays open for you to close.

If the local build breaks, run `npm ci` and `npm run build` again. These regenerate dependencies and build output without clearing task data.
