# Changelog

## [1.0.1] — 2026-07-14

Audit fixes (security + correctness review), the reported search bug, and the
fixes required by the Obsidian community-plugin review. `minAppVersion` raised to
1.8.0 (async `revealLeaf`, `fileManager.trashFile`).

### Fixed — Obsidian reviewer items
- manifest `description` no longer contains "Obsidian"; `authorUrl` points to the
  GitHub profile (not the repo). (`manifest.json`)
- Removed `as any` + the disallowed `no-explicit-any` eslint-disable in
  `secureStore.ts`/`main.ts` (typed the `require` access instead).
- Replaced all inline `el.style.x = …` with `setCssStyles(...)` across the view,
  dashboard, setup, prompt, and recurrence editor.
- Settings section headers use `new Setting().setHeading()`; `setWarning()` →
  `setDestructive()` (settings + delete-list dialogs).
- `document` → `activeDocument` and `setTimeout`/`clearTimeout` →
  `window.*` for pop-out-window compatibility.
- Command id no longer repeats the plugin id (`sync-now`); `revealLeaf` calls
  awaited; emoji regexes given the `u` flag; removed unnecessary type assertions.
- Replaced the `builtin-modules` dependency with Node's `node:module`; committed
  a `package-lock.json`; CI now runs `npm ci` and attaches build-provenance
  attestations to release assets; dropped `!important` from `styles.css`.

### Fixed — audit medium/low
- Completion date is only sent when the line carries a ✅ date (no longer
  overwrites the real completion date with "today"). (`parser/tasks.ts`)
- Auto-reminder fires at 9 AM in the user's local timezone, not UTC.
  (`sync/engine.ts`)
- Settings roam no longer pushes a "now"-stamped default blob when nothing was
  edited locally (last-writer-wins clobber). (`sync/settingsSync.ts`)

Findings from a full security + correctness review, plus the reported search bug.

### Fixed — data loss / correctness (sync engine)
- **Critical: mass untrack/overwrite on cold start.** `managedNoteIndex` relied
  on the metadata cache, which is empty right after startup, so a sync could see
  a list's note as "missing" and untrack (or, with mirrorDeletions on, delete)
  every task, then overwrite the note as empty. Now it reads frontmatter directly
  when the cache is cold, and the reconcile never treats a line as deleted unless
  the note was actually read this cycle. (`src/sync/engine.ts`)
- **Critical: duplicate tasks after a 410/full resync or "Rebuild from
  Microsoft".** `keyToMsid` was built only from existing rows (empty after a
  reset), so every stamped line was re-created as a new MS task. It now also
  includes the freshly-pulled tasks. (`src/sync/engine.ts`)
- One list's error no longer aborts the whole sync (per-list try/catch); an empty
  list-fetch no longer prunes state (transient-hiccup guard); rescheduled
  reminders default `timeZone` to UTC instead of emitting `undefined`.
  (`src/sync/engine.ts`)

### Fixed — search performance
- Typing in search felt laggy because a broad query rendered every match
  (thousands of DOM rows) on the main thread. Search now caps at 200 rendered
  rows with a "refine your search" hint, and the input debounce is 220ms. Empty
  states are now context-aware. (`src/view/todoview.ts`)

### Security hardening
- AES fallback credential key is no longer a portable `key.bin` beside the
  ciphertext; it's derived (scrypt) from host/user-bound material + a random
  salt, so a copied data folder can't be decrypted elsewhere. Legacy `key.bin`
  still honored. (`src/auth/secureStore.ts`)
- Graph client refuses to attach the bearer token to any non-`graph.microsoft.com`
  host (defense against a malicious continuation link). (`src/graph/client.ts`)

### Setup
- Setup wizard: corrected name, clearer step-by-step Entra instructions, and live
  Client ID (GUID) validation. (`src/setup.ts`)



All notable changes to the Microsoft To Do ⇄ Obsidian sync plugin are recorded
here. Newest first. Versions are the `manifest.json` version bumped by the deploy
script.

## [1.0.0] — 2026-07-14

First public release, prepared for submission to the Obsidian community plugin
directory. No functional changes from 0.9.18 — release-prep only:

- Added `LICENSE` (MIT, matching `package.json`) — required for submission.
- Renamed the plugin to **"Sync for Microsoft To Do"** (manifest `name`) to
  avoid implying Microsoft endorsement; `id` stays `msft-todo-sync`.
- Bumped version to `1.0.0` (`manifest.json`, `versions.json`, `package.json`)
  and updated the README title.
- Initialized the git repository and made the initial commit.
- Added CI release automation: `.github/workflows/release.yml` builds and
  publishes a GitHub Release (with `main.js`, `manifest.json`, `styles.css`) on
  any version-tag push, and verifies the tag matches `manifest.json`.
- Added `version-bump.mjs` + an npm `version` script so `npm version <level>`
  syncs `manifest.json`/`versions.json` and stages them.
- Added `.gitattributes` (LF normalization).
- Set `manifest.json` `authorUrl` (GitHub repo) and `fundingUrl` (Buy Me a
  Coffee).

## [0.9.18] — 2026-07-14

### To Do view

- **Multi-select + bulk right-click on missed items.** Missed rows in the
  "Earlier — N missed" section are now selectable: click a row to toggle it,
  shift+click to extend a range across the group (selected rows get the accent
  highlight). When two or more tasks are selected, right-clicking a selected row
  opens a **bulk** menu that applies to every selected task at once — mark
  complete/incomplete, reschedule (Today / Tomorrow / Next week / Pick date…),
  set importance, set a reminder, or delete. Right-clicking a single (unselected)
  row still opens the full single-task menu. Selecting missed items also surfaces
  the existing bulk bar at the top of the list.
  (`src/view/todoview.ts`, `renderMissed` + new `bulkContextMenu`,
  `selectRangeIn`; `styles.css` `.mtd-missed-row` selected/hover states)
- **Task rows honor the same bulk right-click.** Right-clicking a task that is
  part of a 2+ multi-selection now opens the bulk menu instead of the single-task
  menu, so the whole selection can be acted on at once.
  (`src/view/todoview.ts`, `renderTaskRow`)

## [0.9.17] — 2026-07-14

### To Do view

- **Missed items now have the full right-click menu.** Rows in the "Earlier — N
  missed" section on My Day respond to right-click with the same context menu as
  any other task, so they can be rescheduled to any day (Today / Tomorrow / Next
  week / Pick date…), have their due date removed, be completed, flagged, given
  recurrence/reminders, or deleted. The "Add to today" button is unchanged.
  (`src/view/todoview.ts`, `renderMissed`)
- **The importance (star) button now reorders the task.** Marking a task
  important moves it to the top of the list; unmarking moves it to the top of the
  unimportant tasks (just below the remaining important ones). The move is
  written into the view's manual order and switches the sort to "My order" so it
  is visible regardless of the previous sort — mirroring the drag-to-reorder
  behavior. Previously the jump-to-top only fired when marking important, and
  only while already in manual sort on a concrete list; it now works in both
  directions across concrete lists and smart views.
  (`src/view/todoview.ts`, `toggleImportant` + new `moveForImportance`)
