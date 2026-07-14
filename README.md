# Sync for Microsoft To Do (Obsidian plugin)

Two-way sync between Microsoft To Do and your Obsidian vault using the Obsidian
Tasks line format, plus opt-in checklist promotion, a reporting dashboard,
marker-gated Outlook calendar alerts, a pop-out To Do-style view, and bulk
rescheduling.

Desktop only (uses the OAuth external-browser flow and pop-out windows).

---

## Setup at a glance

Setup is guided **inside Obsidian** — the plugin opens a **setup wizard** on
first run that walks you through the one-time Entra app registration, collects
your Client ID + Tenant, and signs you in. No org-specific values are baked into
the plugin, so each user registers/enters their own app (the wizard makes this
quick; you can reopen it any time via the *"Setup guide"* command).

**Where credentials live (security):** your Client ID, Tenant, and sign-in
(refresh) token are stored **encrypted, in a local folder outside your vault** —
so they are never synced by OneDrive/iCloud or copied between devices. Only
non-identifying preferences (sync interval, folder names, toggles) go in the
vault's `data.json`. Encryption uses the OS keystore when available, otherwise
AES-256-GCM with a local key. The settings tab shows the active scheme + path.

Client IDs and Tenant IDs are not secrets (a Tenant ID is publicly discoverable
from your domain), but they identify the org, so they are kept out of the vault
and out of the shipped bundle regardless. The refresh token is the real
credential and is what the out-of-vault encryption protects.

---

## 1. Azure app registration (done once, from the in-app wizard)

The plugin authenticates as a **public client** using PKCE — there is no client
secret. The setup wizard links straight to the portal and lists these exact
steps:

1. **App registrations → New registration.** Name it (e.g. `Obsidian MS To Do`);
   pick your account types.
2. **Authentication → Add a platform → Mobile and desktop applications.**
   - Add the custom redirect URI **`obsidian://msft-todo-auth`** (the wizard has
     a Copy button — it must match exactly).
   - Under **Advanced settings**, set **Allow public client flows = Yes**.
3. **API permissions → Microsoft Graph → Delegated:** `Tasks.ReadWrite`,
   `Calendars.ReadWrite`, `offline_access`, `User.Read`. Grant admin consent if
   your tenant requires it.
4. **Do not** create a client secret.
5. Copy the **Application (client) ID** into step 2 of the wizard, choose your
   tenant (`common`, `organizations`, or a single-tenant GUID), Save, Sign in.

---

## 2. Plugin setup (end user)

1. Copy `main.js`, `manifest.json`, and (when present) `styles.css` into
   `<vault>/.obsidian/plugins/msft-todo-sync/`.
2. Enable **Microsoft To Do Sync** in *Settings → Community plugins*.
3. The **setup wizard opens automatically** on first run (or run the *"Setup
   guide"* command). Follow steps 1–3: register the app, enter Client ID +
   Tenant, Sign in. Your browser opens the Microsoft consent screen and redirects
   back into Obsidian (`obsidian://msft-todo-auth`).
4. Once signed in, the settings tab lists your To Do lists, and the
   **"List Microsoft To Do lists (debug)"** command / ribbon icon prints them.

---

## 3. Build from source & dev-install

```bash
npm install
npm run build     # type-check + production bundle -> main.js
npm run dev       # watch build; re-bundles on save
npm run deploy -- "<vault>/.obsidian/plugins/msft-todo-sync"   # one-shot copy
```

**Hot redeploy for testing:** set `OBSIDIAN_PLUGIN_DIR` to your vault's plugin
folder before `npm run dev` (or `npm run build`) and each successful build copies
`main.js` + `manifest.json` there automatically:

```bash
# PowerShell
$env:OBSIDIAN_PLUGIN_DIR = "C:/…/YourVault/.obsidian/plugins/msft-todo-sync"
npm run dev
```

After a redeploy, reload the plugin in Obsidian (toggle it off/on, or use a
hot-reload plugin) to pick up the new `main.js`.

Requirements: Node 18+, npm. HTTP always goes through Obsidian's `requestUrl`
(never `fetch`) to avoid CORS against `graph.microsoft.com`.

---

## Status

All nine build phases are implemented (see `docs/BUILD_SPEC.md`):

1. Scaffold + PKCE auth (in-app setup wizard; credentials encrypted out-of-vault).
2. One-way MS → Obsidian (delta pull, Tasks-format managed notes).
3. Two-way reconcile (three-way compare, conflict log, first-run preview, auto-poll).
4. Selective sync + full settings tab.
5. Checklist promotion (frontmatter directive + "Send to Microsoft To Do").
6. To Do-style view (smart lists, sort, hide-completed, add/complete/edit/delete).
7. Bulk reschedule (preview + apply, includes overdue).
8. Reporting (dashboard + report note + accruing event log).
9. Calendar events (marker-gated 📆/#event, OFF by default; free To Do reminders).

Status: feature-complete, in polish/adjustment. The managed-note format is
intentionally verbose (it carries sync identity comments) — use the To Do view
or Reading mode for a clean look.

---

## Notes & limitations

- **My Day** and certain special lists are not exposed by the Graph To Do API
  and are not synced. The pop-out view's "Today" is computed locally from due
  dates.
- Tokens: the refresh token (and Client ID/Tenant) are stored **encrypted in a
  local folder outside the vault** — never in the synced vault, never logged. The
  access token lives only in memory. See "Setup at a glance" above.
