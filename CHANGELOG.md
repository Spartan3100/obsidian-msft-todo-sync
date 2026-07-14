# Changelog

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
