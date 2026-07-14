import { Editor, FileSystemAdapter, MarkdownFileInfo, MarkdownView, Notice, Plugin } from "obsidian";
import {
	DEFAULT_SETTINGS,
	MsftTodoSettings,
	MsftTodoSettingTab,
} from "./settings";
import { AuthManager } from "./auth/pkce";
import { LocalAuthStore } from "./auth/secureStore";
import { GraphClient } from "./graph/client";
import { SetupModal } from "./setup";
import { StateStore } from "./sync/state";
import { SyncEngine } from "./sync/engine";
import { SettingsSync } from "./sync/settingsSync";
import { TodoView, VIEW_TYPE_TODO } from "./view/todoview";
import { PromoteListModal } from "./promote";
import {
	DashboardView,
	VIEW_TYPE_DASHBOARD,
	generateReportNote,
} from "./report/dashboard";
import { EventLog } from "./report/eventlog";
import { computeMetrics } from "./report/metrics";
import { CalendarManager } from "./calendar/events";
import { PrioritizeModal } from "./prioritize";

/** Vault data.json holds ONLY non-identifying preferences (safe to OneDrive-sync).
 *  Credentials live in the encrypted out-of-vault store, never here. */
interface PersistedData {
	settings: MsftTodoSettings;
}

export default class MsftTodoSyncPlugin extends Plugin {
	settings!: MsftTodoSettings;
	auth!: AuthManager;
	graph!: GraphClient;
	state!: StateStore;
	engine!: SyncEngine;
	settingsSync!: SettingsSync;
	eventLog!: EventLog;

	private syncing = false;
	private cachedEmail?: string;

	/** Epoch ms of the last successful sync (in-memory; shown in the UI). */
	lastSyncAt: number | null = null;

	/** Live sync progress for the progress bar (null when idle). */
	syncProgress: { current: number; total: number; label: string } | null = null;

	/** Whether the in-flight sync is a manual (interactive) one. */
	private currentInteractive = false;

	/** True while a MANUAL sync is in flight — background syncs stay invisible. */
	get isSyncing(): boolean {
		return this.syncing && this.currentInteractive;
	}

	/** User's primary address (for calendar invite copy), fetched + cached once. */
	private async userEmail(): Promise<string | undefined> {
		if (this.cachedEmail) return this.cachedEmail;
		try {
			const me = await this.graph.getMe();
			this.cachedEmail = me.userPrincipalName ?? undefined;
		} catch {
			/* ignore */
		}
		return this.cachedEmail;
	}

	async onload() {
		await this.loadSettings();

		const basePath = this.vaultBasePath();
		const store = new LocalAuthStore(basePath);
		this.auth = new AuthManager(store);
		this.graph = new GraphClient(this.auth);
		this.state = new StateStore(basePath);
		this.engine = new SyncEngine(this.app, this.graph, this.state, () => this.settings);
		this.engine.calendar = new CalendarManager(
			this.graph,
			() => this.settings,
			() => this.userEmail()
		);
		// Lightweight per-list tick: update only the progress bar, and only for
		// manual syncs (background syncs stay silent).
		this.engine.onProgress = (p) => {
			if (!this.currentInteractive) return;
			this.syncProgress = p;
			this.updateSyncProgress();
		};
		this.settingsSync = new SettingsSync(
			this.graph,
			() => this.settings,
			(remote) => this.adoptRoamedSettings(remote)
		);
		this.eventLog = new EventLog(basePath);

		// obsidian://msft-todo-auth?code=...&state=...
		this.registerObsidianProtocolHandler("msft-todo-auth", async (params) => {
			if (params.error) {
				new Notice(
					`Microsoft sign-in error: ${params.error_description || params.error}`
				);
				return;
			}
			const code = params.code;
			const state = params.state;
			if (!code || !state) {
				new Notice("Sign-in callback missing code/state.");
				return;
			}
			try {
				await this.auth.completeSignIn(code, state);
				new Notice("Signed in to Microsoft To Do.");
				// Rehydrate settings from the account right after connecting.
				void this.settingsSync.pull().catch((err) =>
					console.error("[msft-todo-sync] settings roam pull failed:", (err as Error).message)
				);
			} catch (e) {
				new Notice(`Sign-in failed: ${(e as Error).message}`);
			}
		});

		this.registerView(VIEW_TYPE_TODO, (leaf) => new TodoView(leaf, this));
		this.registerView(VIEW_TYPE_DASHBOARD, (leaf) => new DashboardView(leaf, this));

		this.addRibbonIcon("check-circle", "Microsoft To Do: open view", () => {
			void this.activateView();
		});

		this.addRibbonIcon("refresh-cw", "Microsoft To Do: sync now", async () => {
			await this.syncNow();
		});

		this.addCommand({
			id: "msft-todo-open-view",
			name: "Open To Do view",
			callback: () => this.activateView(),
		});

		this.addCommand({
			id: "msft-todo-setup",
			name: "Setup guide",
			callback: () => new SetupModal(this.app, this).open(),
		});

		this.addCommand({
			id: "sync-now",
			name: "Sync now",
			callback: async () => {
				await this.syncNow();
			},
		});

		this.addCommand({
			id: "msft-todo-prioritize",
			name: "Prioritize tasks (suggest important + schedule)",
			callback: () => {
				new PrioritizeModal(this.app, this, this.state.allTasks(), "all lists").open();
			},
		});

		this.addCommand({
			id: "msft-todo-rebuild",
			name: "Rebuild from Microsoft (clear duplicates)",
			callback: async () => {
				if (!this.auth.isSignedIn()) {
					new Notice("Not signed in. Run the setup guide first.");
					return;
				}
				const notice = new Notice("Rebuilding from Microsoft…", 0);
				try {
					const r = await this.engine.rebuildFromMicrosoft();
					this.lastSyncAt = Date.now();
					notice.hide();
					new Notice(`Rebuilt ${r.tasksWritten} task(s) across ${r.listsSynced} list(s).`);
					this.refreshViews();
				} catch (e) {
					notice.hide();
					new Notice(`Rebuild failed: ${(e as Error).message}`, 8000);
				}
			},
		});

		this.addCommand({
			id: "msft-todo-sign-in",
			name: "Sign in to Microsoft To Do",
			callback: async () => {
				try {
					await this.startSignIn();
				} catch (e) {
					new Notice(`Sign-in failed: ${(e as Error).message}`);
				}
			},
		});

		this.addCommand({
			id: "msft-todo-list-lists",
			name: "List Microsoft To Do lists (debug)",
			callback: async () => {
				await this.printLists();
			},
		});

		this.addCommand({
			id: "msft-todo-send-to-todo",
			name: "Send to Microsoft To Do",
			editorCallback: (editor, view) => this.sendToTodo(editor, view),
		});

		this.addCommand({
			id: "msft-todo-reschedule-tomorrow",
			name: "Reschedule remaining in view → tomorrow",
			callback: () => this.rescheduleActiveView(false),
		});

		this.addCommand({
			id: "msft-todo-reschedule-pick",
			name: "Reschedule remaining in view → pick date",
			callback: () => this.rescheduleActiveView(true),
		});

		this.addCommand({
			id: "msft-todo-dashboard",
			name: "Open reporting dashboard",
			callback: () => this.activateDashboard(),
		});

		this.addCommand({
			id: "msft-todo-report-note",
			name: "Generate report note",
			callback: () => void this.generateReportNote(),
		});

		this.addSettingTab(new MsftTodoSettingTab(this.app, this));

		// First-run: guide the user through setup automatically.
		if (!this.auth.isConfigured()) {
			this.app.workspace.onLayoutReady(() => {
				new SetupModal(this.app, this).open();
			});
		}

		// Rehydrate settings from the Microsoft account (source of truth). Runs
		// non-blocking; adopts the roamed copy only if it's newer than local.
		if (this.auth.isSignedIn()) {
			void this.settingsSync.pull().catch((e) =>
				console.error("[msft-todo-sync] settings roam pull failed:", (e as Error).message)
			);
		}

		this.startAutoPoll();
	}

	onunload() {
		// Phase 1 registers only auto-cleaned resources (commands, ribbon,
		// protocol handler, settings tab). Timers/views arrive in later phases.
	}

	/** Kick off the PKCE flow: build URL, open the system browser. */
	async startSignIn(): Promise<void> {
		const url = await this.auth.beginSignIn();
		this.openExternal(url);
		new Notice("Complete sign-in in your browser, then return to Obsidian.");
	}

	/** Two-way sync. interactive=false suppresses first-run preview modals (auto-poll). */
	async syncNow(interactive = true): Promise<void> {
		if (!this.auth.isSignedIn()) {
			if (interactive) new Notice("Not signed in. Run the setup guide first.");
			return;
		}
		if (this.syncing) {
			if (interactive) new Notice("A sync is already running.");
			return;
		}
		this.syncing = true;
		this.currentInteractive = interactive;
		try {
			const result = await this.engine.syncNow(interactive);
			this.recordSnapshot();
			this.lastSyncAt = Date.now();
			// Fold in any settings roamed from another device (best-effort).
			void this.settingsSync.pull().catch((e) =>
				console.error("[msft-todo-sync] settings roam pull failed:", (e as Error).message)
			);
			if (interactive) {
				const extra =
					(result.created ? `, ${result.created} created in MS` : "") +
					(result.conflicts ? `, ${result.conflicts} conflict(s) logged` : "");
				new Notice(
					`Synced ${result.tasksWritten} task(s) across ${result.listsSynced} list(s)${extra}.`
				);
			}
			// Re-render only when something actually changed (or on a manual
			// sync) — avoids a background poll resetting scroll every 30s.
			if (interactive || result.changed > 0) this.refreshViews();
		} catch (e) {
			if (interactive) new Notice(`Sync failed: ${(e as Error).message}`, 8000);
			console.error("[msft-todo-sync] sync failed:", e);
		} finally {
			this.syncing = false;
			this.currentInteractive = false;
			this.syncProgress = null;
			this.updateSyncProgress();
		}
	}

	/** Push current sync progress to open views without a full re-render. */
	private updateSyncProgress(): void {
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_TODO)) {
			if (leaf.view instanceof TodoView) leaf.view.setProgress(this.syncProgress);
		}
	}

	/** Delete a list (optionally moving its tasks elsewhere first). */
	async deleteList(
		listId: string,
		opts: { moveToListId?: string; includeCompleted: boolean }
	): Promise<void> {
		try {
			const { moved } = await this.engine.deleteList(listId, opts);
			this.notify(
				opts.moveToListId
					? `Moved ${moved} task(s) and deleted the list.`
					: "List deleted."
			);
			this.refreshViews();
			if (opts.moveToListId) void this.syncNow(false); // pull moved tasks into target
		} catch (e) {
			new Notice(`Delete failed: ${(e as Error).message}`, 8000);
			console.error("[msft-todo-sync] delete list failed:", e);
		}
	}

	private autoPollId: number | null = null;

	private startAutoPoll(): void {
		const secs = Math.max(10, this.settings.syncIntervalSeconds || 30);
		this.autoPollId = window.setInterval(() => {
			void this.syncNow(false);
		}, secs * 1000);
		this.registerInterval(this.autoPollId);
	}

	/** Restart the background poll after the interval setting changes (e.g. roamed in). */
	private restartAutoPoll(): void {
		if (this.autoPollId !== null) window.clearInterval(this.autoPollId);
		this.startAutoPoll();
	}

	/** Phase 5: promote the current line/selection to Microsoft To Do. */
	private async sendToTodo(editor: Editor, view: MarkdownView | MarkdownFileInfo): Promise<void> {
		if (!this.auth.isSignedIn()) {
			new Notice("Not signed in. Run the setup guide first.");
			return;
		}
		const file = view.file;
		if (!file) return;
		const from = editor.getCursor("from").line;
		const to = editor.getCursor("to").line;

		let listNames: string[] = [];
		try {
			listNames = (await this.graph.listTaskLists()).map((l) => l.displayName);
		} catch (e) {
			new Notice(`Could not load lists: ${(e as Error).message}`);
			return;
		}

		new PromoteListModal(this.app, listNames, this.settings.defaultInboxList, (listName) => {
			void this.mutate(async () => {
				const n = await this.engine.promoteEditorLines(editor, file.path, listName, from, to);
				new Notice(
					n > 0
						? `Sent ${n} task(s) to "${listName}".`
						: "No un-tracked checkbox lines in the selection."
				);
			});
		}).open();
	}

	/** Reschedule via the most recent open To Do view. */
	private rescheduleActiveView(pickDate: boolean): void {
		const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE_TODO)[0];
		if (!leaf || !(leaf.view instanceof TodoView)) {
			new Notice("Open the To Do view first, then reschedule.");
			return;
		}
		const d = pickDate
			? null
			: (() => {
					const t = new Date();
					t.setDate(t.getDate() + 1);
					return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
				})();
		leaf.view.reschedule(d);
	}

	/** Open (or reveal) the To Do view in the right sidebar. */
	async activateView(): Promise<void> {
		const { workspace } = this.app;
		let leaf = workspace.getLeavesOfType(VIEW_TYPE_TODO)[0];
		if (!leaf) {
			// Open as a full main-area tab — the 3-pane view needs the width,
			// and it's far more discoverable than a narrow sidebar leaf.
			leaf = workspace.getLeaf("tab");
			await leaf.setViewState({ type: VIEW_TYPE_TODO, active: true });
		}
		await workspace.revealLeaf(leaf);
	}

	/** Re-render any open To Do / dashboard views (e.g. after a sync). */
	refreshViews(): void {
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_TODO)) {
			if (leaf.view instanceof TodoView) leaf.view.refresh();
		}
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_DASHBOARD)) {
			if (leaf.view instanceof DashboardView) leaf.view.refresh();
		}
	}

	async activateDashboard(): Promise<void> {
		const { workspace } = this.app;
		let leaf = workspace.getLeavesOfType(VIEW_TYPE_DASHBOARD)[0];
		if (!leaf) {
			leaf = workspace.getLeaf("tab");
			await leaf.setViewState({ type: VIEW_TYPE_DASHBOARD, active: true });
		}
		await workspace.revealLeaf(leaf);
	}

	async generateReportNote(): Promise<void> {
		const items = this.state.allTasks().map((i) => ({ task: i.task, listName: i.listName }));
		const m = computeMetrics(items);
		const path = await generateReportNote(this.app, m, this.settings.managedFolder);
		new Notice(`Report written to ${path}`);
	}

	private recordSnapshot(): void {
		if (!this.settings.reportEventLogEnabled) return;
		const all = this.state.allTasks();
		const completed = all.filter((i) => i.task.status === "completed").length;
		const d = new Date();
		this.eventLog.append({
			date: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`,
			ts: Date.now(),
			open: all.length - completed,
			completed,
		});
	}

	notify(msg: string): void {
		new Notice(msg);
	}

	/** Run a view-initiated engine mutation, then refresh views; report errors. */
	async mutate(fn: () => Promise<void>): Promise<void> {
		try {
			await fn();
			this.refreshViews();
		} catch (e) {
			new Notice(`Action failed: ${(e as Error).message}`, 6000);
			console.error("[msft-todo-sync] view action failed:", e);
		}
	}

	private async printLists(): Promise<void> {
		if (!this.auth.isSignedIn()) {
			new Notice("Not signed in. Run the setup guide first.");
			return;
		}
		try {
			const lists = await this.graph.listTaskLists();
			const names = lists.map((l) => `• ${l.displayName}`).join("\n");
			new Notice(`Microsoft To Do lists (${lists.length}):\n${names}`, 8000);
			console.log("[msft-todo-sync] lists:", lists.map((l) => l.displayName));
		} catch (e) {
			new Notice(`Failed to list lists: ${(e as Error).message}`);
		}
	}

	/** Open a URL in the OS browser (Electron shell, with a window.open fallback). */
	openExternal(url: string): void {
		try {
			const req = (window as unknown as { require?: (m: string) => unknown }).require;
			const electron = req?.("electron") as
				| { shell?: { openExternal?: (u: string) => void } }
				| undefined;
			if (electron?.shell?.openExternal) {
				electron.shell.openExternal(url);
				return;
			}
		} catch {
			/* fall through to window.open */
		}
		window.open(url, "_blank");
	}

	private vaultBasePath(): string {
		const adapter = this.app.vault.adapter;
		if (adapter instanceof FileSystemAdapter) return adapter.getBasePath();
		return this.app.vault.getName();
	}

	// ---- settings persistence -----------------------------------------------
	//
	// The vault's data.json is a local cache; the Microsoft account is the source
	// of truth. Every local change stamps settingsUpdatedAt and roams the settings
	// to the account; a fresh install pulls them back on sign-in.

	private async loadSettings(): Promise<void> {
		const raw = (await this.loadData()) as Partial<PersistedData> | null;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, raw?.settings ?? {});
	}

	/** Write settings to the local cache only (no timestamp bump, no roam push). */
	private async persistSettings(): Promise<void> {
		const data: PersistedData = { settings: this.settings };
		await this.saveData(data);
	}

	/** Persist a local settings change: stamp it, cache it, and roam it to the account. */
	async saveSettings(): Promise<void> {
		this.settings.settingsUpdatedAt = new Date().toISOString();
		await this.persistSettings();
		this.settingsSync?.push();
	}

	/** Adopt settings roamed from the account (already determined to be newer).
	 *  Does not bump the timestamp or re-push — this IS the newer copy. */
	private async adoptRoamedSettings(remote: Partial<MsftTodoSettings>): Promise<void> {
		const prevInterval = this.settings.syncIntervalSeconds;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, remote);
		await this.persistSettings();
		this.refreshViews();
		if (this.settings.syncIntervalSeconds !== prevInterval) this.restartAutoPoll();
	}
}
