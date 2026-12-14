# Aetheris

A local macOS workspace for running coding tasks in separate Git worktrees. This repository runs independently from a source checkout you want to work on.

## Run locally

Use macOS with Git, Node.js 22.19 or newer and npm. From this directory, run:

```sh
npm ci
npm start
```

Installation downloads the locked dependencies and Electron binary. Launching rebuilds the unsigned development app. A graphical desktop is required for the app and the Playwright test.

| Command | What it does |
| --- | --- |
| `npm run check` | Type-checks application, tests and fixtures. |
| `npm test` | Runs the offline unit and integration tests using Node and tsx. |
| `npm run test:desktop` | Rebuilds and launches Electron with a disposable profile under Playwright. |
| `npm run build` | Rebuilds the application in `dist/`. |
| `npm run lint` | Checks source, scripts and fixtures with Biome. |
| `npm run format` | Formats those files and project configuration in place. |

Use the offline tests for development. They require no provider accounts or customer repositories. Keep desktop test names prefixed with `desktop:` in `tests/desktop.test.ts` so a regular test run can skip GUI work.

## Architecture

- The Electron main process in `src/main/index.ts` owns windows, application lifecycle and trusted IPC endpoints. The local worker owns SQLite, Git worktrees and provider sessions.
- The sandboxed React renderer in `src/renderer/` loads local assets. It accesses task operations through the isolated preload in `src/preload/`. Keep credentials, filesystem authority and raw provider handles on the worker side.
- The build bundles the preload as CommonJS and the main process as ESM. Provider packages stay external so they can resolve their own resources. Desktop development requires the installed dependencies alongside `dist/`.

## Providers and recovery

Live workers require a configured Pi account or an authenticated local Claude or Antigravity client. A provider connection can incur usage charges. Keep credentials in the provider's own configuration. Use a disposable repository for the first live run.

Closing the last window leaves work running. Click the Dock icon to reopen Aetheris. If you need to restart, quit the app and inspect the task on return before resuming with its original provider. Check `git worktree list` in the original repository to locate saved work, then `git -C "/path/to/worktree" status` to inspect edits. Preserve uncommitted changes and untracked files before removing a worktree. Avoid deleting the app's data directory during recovery.

If the local build breaks, run `npm ci` and `npm run build` again. These regenerate dependencies and build output without clearing task data.
