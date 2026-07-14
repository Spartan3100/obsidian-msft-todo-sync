# Build Spec — Obsidian ⇄ Microsoft To Do Sync Plugin

> Authoritative specification. Build in the phase order at the bottom; pause for
> the user to test at each phase gate before moving on. Do NOT re-litigate design
> decisions already settled here.

## 0. Goal
Obsidian community plugin that two-way syncs Microsoft To Do tasks with the vault
using the Obsidian Tasks-plugin line format, plus: opt-in promotion of existing
in-note checklists, an advanced reporting dashboard, marker-gated Outlook
calendar-event alerts, a pop-out To Do-style view, and a bulk "reschedule
remaining tasks" command. Target user is an experienced MS 365 / Graph developer.
Prioritize stability over cleverness, minimal blast radius, safe defaults.

## 1. Tech stack
- TypeScript, esbuild, obsidian-sample-plugin layout.
- HTTP: always Obsidian `requestUrl`, never `fetch` (CORS on graph.microsoft.com).
- No native modules. State persists as JSON (plugin data store + dedicated JSON
  state file, §7). No SQLite.
- Charting: lightweight lib (uPlot or Chart.js). Plotly only if user asks
  (~3MB). Release ZIP < 31 MB.
- manifest id `msft-todo-sync`, isDesktopOnly true, minAppVersion 1.5.0.

## 2. Azure app registration (public client)
- Platform: Mobile and desktop applications. Allow public client flows = Yes.
- Redirect URI: `obsidian://msft-todo-auth`
- Delegated Graph perms: Tasks.ReadWrite, Calendars.ReadWrite, offline_access,
  User.Read. No client secret (PKCE). Client ID + tenant entered in settings.

## 3. Modules
main.ts, settings.ts, auth/pkce.ts, graph/client.ts, graph/types.ts,
parser/tasks.ts, sync/engine.ts, sync/state.ts, sync/reschedule.ts,
report/metrics.ts, report/dashboard.ts, view/todoview.ts, calendar/events.ts.

## 4. Auth (PKCE via obsidian:// protocol)
1. Sign in: generate code_verifier + S256 code_challenge + state; stash verifier+state.
2. Open authorize URL in external browser (shell.openExternal / window.open).
   `https://login.microsoftonline.com/{tenant}/oauth2/v2.0/authorize` with
   redirect_uri=obsidian://msft-todo-auth, response_type=code, code_challenge,
   code_challenge_method=S256, scope, state.
3. registerObsidianProtocolHandler("msft-todo-auth", handler); validate state.
4. Exchange at /oauth2/v2.0/token (POST via requestUrl, form-encoded) with verifier.
   Store refresh token in plugin data; access token + expiry in memory. Refresh
   ~5 min before expiry and on 401. Never log tokens.

## 5. Graph endpoints
- Lists: GET /me/todo/lists
- Tasks: GET/POST/PATCH/DELETE /me/todo/lists/{listId}/tasks[/{taskId}]
- Delta: GET /me/todo/lists/{listId}/tasks/delta — persist @odata.deltaLink;
  poll via deltaLink; handle @removed.
- Events: POST/PATCH/DELETE /me/events
- My Day / special lists NOT in Graph — do not sync; Today is computed locally.
- Handle 429 (Retry-After, exp backoff). dueDateTime/reminderDateTime are
  {dateTime, timeZone} — normalize TZ carefully.

## 6. Task representation & field mapping
Tasks-plugin lines with hidden identity comment:
`- [ ] Call vendor 📅 2026-07-15 ⏫ <!-- msid:AAMk...==|listId:AQMk... -->`
| Obsidian | Graph | Dir |
| `- [ ]`/`- [x]` | status open/completed | both |
| 📅 date | dueDateTime | both |
| ✅ date | completedDateTime | both |
| ⏫/🔺 high, 🔼 normal, 🔽/⏬ low | importance | both |
| indented sub-line/note | body | both (partial) |
| 🔁 recurrence | recurrence | basic only |
| ⏰ time (§11) | reminderDateTime | both |
Deferred v1: 🛫 start, ⏳ scheduled (no Graph equiv), checklist subtasks/steps.

## 7. Sync engine (two-way delta polling)
- Poll interval configurable (default 30s) + Sync now command & ribbon.
- State DB (JSON): per task {msid, listId, etagOrLastModified, localHash,
  lastSyncedDue, eventId?}; per list deltaLink. Enables three-way compare.
- Cycle: pull MS deltas → scan managed folder + opted-in notes → reconcile → apply.
- Conflict: only MS changed→write local; only local→PATCH MS; both→newer
  lastModifiedDateTime wins (tiebreak recent/ms/obsidian, default recent). Loser
  appended to Sync Conflicts.md.
- Deletions: local [x]→PATCH completed in MS; MS @removed→remove local line;
  local line deleted→UN-TRACK only by default (mirrorDeletions default OFF).
- First-run: preview per list, apply only on confirm.

## 8. Selective list sync
Settings lists all todo/lists; syncMode all|selected. Only selected lists poll.

## 9. Reporting
Dashboard ItemView (charts+filters) + "Generate report note" command.
- Available immediately from Graph fields: completion count/rate, created-vs-
  completed throughput/week, overdue aging buckets, per-list/per-priority dist.
- Accrues over time (append-only event log): point-in-time open counts, reopened
  tasks, time-in-state. UI must label fidelity honestly.

## 10. Checklist promotion (opt-in only)
Scope = managed folder + opted-in notes only (never whole-vault scan on poll).
- Frontmatter `msft-todo-list: <List Name>` → every checkbox syncs to that list.
- Command "Send to Microsoft To Do" on line/selection → tag msid + prompt list.
Promoted items stay in place, gain hidden msid comment. No-list ad-hoc → auto
"Obsidian Inbox" list.

## 11. Calendar alerts (marker-gated, OFF by default)
- Master setting createCalendarEvents default OFF.
- Only tasks with explicit marker (📆 or #event) OR explicit scheduled time →
  events. Never auto-event every dated task.
- POST /me/events with start/end, isReminderOn true, reminderMinutesBeforeStart
  (default 30). Store eventId in state row.
- One-way task→event. Task change→PATCH; completed/deleted→cancel/delete.
- emailInviteCopy (default off) = add user as attendee. Independently,
  setTodoReminderOnDue (default ON) sets task reminderDateTime+isReminderOn.

## 12. Pop-out To Do view
Custom ItemView, sidebar + detachable OS window (moveLeafToPopout). 3-pane: left
rail lists, center task pane, right detail. Smart lists: Today (local, incl
overdue), Important, Planned, All, Completed. All actions via same engine/state.

## 13. Bulk reschedule
Command + view buttons: "→ tomorrow" and "→ pick date". Always preview first,
apply on confirm. Selection: not done AND due ≤ today (includes overdue). Scope:
currently viewed list/smart-list. Apply shifts dueDateTime + task reminder + linked
event together.

## 14. Settings schema
clientId, tenant, syncMode('all'|'selected'), selectedListIds[],
syncIntervalSeconds(30), managedFolder("MSFT To Do"),
conflictTiebreak('recent'|'ms'|'obsidian', 'recent'), mirrorDeletions(false),
createCalendarEvents(false), reminderMinutesBeforeStart(30), emailInviteCopy(false),
setTodoReminderOnDue(true), defaultInboxList("Obsidian Inbox"),
reportEventLogEnabled(true).

## 15. Build phases (pause for testing at each gate)
1. Scaffold + auth. Gate: user signs in, lists print.
2. One-way MS→Obsidian (delta pull, parser, write managed notes). Gate: lists render.
3. Two-way + state DB + conflict log + first-run preview. mirrorDeletions OFF.
4. Selective sync + settings tab.
5. Checklist promotion (directive + command).
6. Pop-out view (3-pane, smart lists, add/complete).
7. Bulk reschedule (preview + apply).
8. Reporting (dashboard + report note; event log accrual).
9. Calendar events (OFF by default; user opts in).

## 16. Testing checklist (each phase)
Rebuild/reload; run sync 10+ min (no dupes, stable delta, no runaway PATCH);
msid comments invisible in reading view + survive edits; two-sided edit →
tiebreak+conflict log; local delete does NOT delete server-side (default);
simulate 429 → backoff.

## 17. Gotchas
CORS: requestUrl only. My Day not in Graph. Redirect URI exact custom scheme.
Delta tokens persist across restarts per list. Time zones {dateTime,timeZone}.
Honor Retry-After. Idempotency: key off msid + state snapshot, never text matching.
