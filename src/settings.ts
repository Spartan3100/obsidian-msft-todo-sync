import { App, Notice, PluginSettingTab, Setting } from "obsidian";
import type MsftTodoSyncPlugin from "./main";
import { SetupModal } from "./setup";

export type SyncMode = "all" | "selected";
export type ConflictTiebreak = "recent" | "ms" | "obsidian";

/**
 * Non-identifying preferences only. These persist in the vault's data.json and
 * are safe to sync via OneDrive. Credentials (Client ID, Tenant, refresh token)
 * live in the encrypted out-of-vault store (see auth/secureStore.ts), NOT here.
 *
 * Declared in full now (spec §14) to avoid churn; only a subset is surfaced in
 * the Phase 1 UI.
 */
export interface ListGroup {
	name: string;
	listIds: string[];
}

export interface MsftTodoSettings {
	syncMode: SyncMode;
	selectedListIds: string[];
	syncIntervalSeconds: number;
	managedFolder: string;

	/** User-defined list groups (Graph doesn't expose To Do groups). */
	listGroups: ListGroup[];

	/** Manual task order for the "My order" sort / drag-reorder, keyed by list id
	 *  (concrete lists) or "smart:<key>" (Today/Important/… aggregate views).
	 *  Roams with the rest of settings through the user's Microsoft account. */
	taskOrder: Record<string, string[]>;

	/** ISO timestamp of the last local settings change. Drives last-writer-wins
	 *  reconciliation with the copy roamed through the Microsoft account. */
	settingsUpdatedAt: string;

	conflictTiebreak: ConflictTiebreak;
	mirrorDeletions: boolean;

	createCalendarEvents: boolean;
	reminderMinutesBeforeStart: number;
	emailInviteCopy: boolean;
	setTodoReminderOnDue: boolean;

	defaultInboxList: string;
	reportEventLogEnabled: boolean;

	/** Play a chime when a task is marked complete in the To Do view. */
	completionSound: boolean;

	/** Mirror images embedded in per-task notes to Microsoft as task attachments,
	 *  so they roam with the account and rehydrate on a fresh install. */
	syncImages: boolean;
}

export const DEFAULT_SETTINGS: MsftTodoSettings = {
	syncMode: "all",
	selectedListIds: [],
	syncIntervalSeconds: 30,
	managedFolder: "MSFT To Do",
	listGroups: [],
	taskOrder: {},
	settingsUpdatedAt: "",

	conflictTiebreak: "recent",
	mirrorDeletions: false,

	createCalendarEvents: false,
	reminderMinutesBeforeStart: 30,
	emailInviteCopy: false,
	setTodoReminderOnDue: true,

	defaultInboxList: "Obsidian Inbox",
	reportEventLogEnabled: true,
	completionSound: true,
	syncImages: true,
};

export class MsftTodoSettingTab extends PluginSettingTab {
	plugin: MsftTodoSyncPlugin;

	constructor(app: App, plugin: MsftTodoSyncPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		new Setting(containerEl)
			.setName(`Microsoft To Do Sync (v${this.plugin.manifest.version})`)
			.setHeading();

		// ---- Connection ----
		new Setting(containerEl).setName("Connection").setHeading();

		const configured = this.plugin.auth.isConfigured();
		const signedIn = this.plugin.auth.isSignedIn();

		const statusText = !configured
			? "Not set up. Run the setup guide to register and connect your app."
			: signedIn
				? "Signed in."
				: "App details saved, but not signed in.";

		const conn = new Setting(containerEl).setName("Status").setDesc(statusText);

		conn.addButton((btn) =>
			btn
				.setButtonText(configured ? "Setup guide" : "Run setup guide")
				.setCta()
				.onClick(() => new SetupModal(this.app, this.plugin).open())
		);

		if (configured && !signedIn) {
			conn.addButton((btn) =>
				btn.setButtonText("Sign in").onClick(async () => {
					try {
						await this.plugin.startSignIn();
					} catch (e) {
						new Notice(`Sign-in failed: ${(e as Error).message}`);
					}
				})
			);
		}

		if (signedIn) {
			conn.addButton((btn) =>
				btn.setButtonText("Test connection").onClick(async () => {
					try {
						const me = await this.plugin.graph.getMe();
						new Notice(
							`Connected as ${me.displayName ?? me.userPrincipalName ?? "unknown user"}.`
						);
					} catch (e) {
						new Notice(`Connection test failed: ${(e as Error).message}`);
					}
				})
			);
			conn.addButton((btn) =>
				btn
					.setButtonText("Sign out")
					.setDestructive()
					.onClick(async () => {
						await this.plugin.auth.signOut();
						new Notice("Signed out of Microsoft To Do.");
						this.display();
					})
			);
		}

		if (configured) {
			const info = containerEl.createEl("p", { cls: "setting-item-description" });
			info.setText(
				`Credentials are encrypted (${this.plugin.auth.encryptionScheme()}) outside the vault ` +
					`at: ${this.plugin.auth.storeLocation()}`
			);
		}

		if (!signedIn) return;

		// ---- Sync ----
		new Setting(containerEl).setName("Sync").setHeading();

		new Setting(containerEl)
			.setName("Sync now")
			.setDesc("Run a two-way sync immediately.")
			.addButton((btn) =>
				btn
					.setButtonText("Sync now")
					.setCta()
					.onClick(async () => {
						await this.plugin.syncNow();
					})
			);

		new Setting(containerEl)
			.setName("Which lists to sync")
			.setDesc("Sync every To Do list, or pick specific ones.")
			.addDropdown((d) =>
				d
					.addOption("all", "All lists")
					.addOption("selected", "Selected lists")
					.setValue(this.plugin.settings.syncMode)
					.onChange(async (v) => {
						this.plugin.settings.syncMode = v as SyncMode;
						await this.plugin.saveSettings();
						this.display();
					})
			);

		if (this.plugin.settings.syncMode === "selected") {
			const picker = containerEl.createDiv({ cls: "mtd-list-picker" });
			picker.setText("Loading lists…");
			this.plugin.graph
				.listTaskLists()
				.then((lists) => {
					picker.empty();
					for (const list of lists) {
						new Setting(picker).setName(list.displayName).addToggle((t) =>
							t
								.setValue(this.plugin.settings.selectedListIds.includes(list.id))
								.onChange(async (on) => {
									const set = new Set(this.plugin.settings.selectedListIds);
									if (on) set.add(list.id);
									else set.delete(list.id);
									this.plugin.settings.selectedListIds = [...set];
									await this.plugin.saveSettings();
								})
						);
					}
				})
				.catch((e) => picker.setText(`Failed to load lists: ${(e as Error).message}`));
		}

		new Setting(containerEl)
			.setName("Auto-sync interval (seconds)")
			.setDesc("How often to poll in the background. Minimum 10.")
			.addText((t) =>
				t
					.setValue(String(this.plugin.settings.syncIntervalSeconds))
					.onChange(async (v) => {
						const n = parseInt(v, 10);
						if (!isNaN(n)) {
							this.plugin.settings.syncIntervalSeconds = Math.max(10, n);
							await this.plugin.saveSettings();
						}
					})
			);

		new Setting(containerEl)
			.setName("Managed folder")
			.setDesc("Folder where synced list notes live.")
			.addText((t) =>
				t.setValue(this.plugin.settings.managedFolder).onChange(async (v) => {
					this.plugin.settings.managedFolder = v.trim() || "MSFT To Do";
					await this.plugin.saveSettings();
				})
			);

		// ---- Reconcile / safety ----
		new Setting(containerEl).setName("Conflicts & deletions").setHeading();

		new Setting(containerEl)
			.setName("Conflict tiebreak")
			.setDesc("When a task is edited on both sides, who wins.")
			.addDropdown((d) =>
				d
					.addOption("recent", "Most recent edit")
					.addOption("ms", "Microsoft always wins")
					.addOption("obsidian", "Obsidian always wins")
					.setValue(this.plugin.settings.conflictTiebreak)
					.onChange(async (v) => {
						this.plugin.settings.conflictTiebreak = v as ConflictTiebreak;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Mirror local deletions to Microsoft")
			.setDesc(
				"DANGER: when ON, deleting a task line in Obsidian deletes it in Microsoft To Do. " +
					"Default OFF — a deleted line only stops being tracked."
			)
			.addToggle((t) =>
				t.setValue(this.plugin.settings.mirrorDeletions).onChange(async (on) => {
					this.plugin.settings.mirrorDeletions = on;
					await this.plugin.saveSettings();
				})
			);

		// ---- Checklist promotion ----
		new Setting(containerEl).setName("Checklist promotion").setHeading();
		new Setting(containerEl)
			.setName("Default inbox list")
			.setDesc('Ad-hoc "Send to Microsoft To Do" items with no chosen list go here.')
			.addText((t) =>
				t.setValue(this.plugin.settings.defaultInboxList).onChange(async (v) => {
					this.plugin.settings.defaultInboxList = v.trim() || "Obsidian Inbox";
					await this.plugin.saveSettings();
				})
			);

		// ---- Reminders & calendar (Phase 9) ----
		new Setting(containerEl).setName("Reminders & calendar events").setHeading();

		new Setting(containerEl)
			.setName("Set a To Do reminder on due tasks")
			.setDesc("Free Microsoft To Do nudge at the due date/time.")
			.addToggle((t) =>
				t.setValue(this.plugin.settings.setTodoReminderOnDue).onChange(async (on) => {
					this.plugin.settings.setTodoReminderOnDue = on;
					await this.plugin.saveSettings();
				})
			);

		new Setting(containerEl)
			.setName("Create Outlook calendar events")
			.setDesc(
				"OFF by default. When ON, only tasks marked 📆 or #event (or with a scheduled time) " +
					"become calendar events."
			)
			.addToggle((t) =>
				t.setValue(this.plugin.settings.createCalendarEvents).onChange(async (on) => {
					this.plugin.settings.createCalendarEvents = on;
					await this.plugin.saveSettings();
					this.display();
				})
			);

		if (this.plugin.settings.createCalendarEvents) {
			new Setting(containerEl)
				.setName("Reminder minutes before start")
				.addText((t) =>
					t
						.setValue(String(this.plugin.settings.reminderMinutesBeforeStart))
						.onChange(async (v) => {
							const n = parseInt(v, 10);
							if (!isNaN(n)) {
								this.plugin.settings.reminderMinutesBeforeStart = Math.max(0, n);
								await this.plugin.saveSettings();
							}
						})
				);

			new Setting(containerEl)
				.setName("Email me a copy (add me as attendee)")
				.setDesc("Produces the Outlook invite email. Off by default.")
				.addToggle((t) =>
					t.setValue(this.plugin.settings.emailInviteCopy).onChange(async (on) => {
						this.plugin.settings.emailInviteCopy = on;
						await this.plugin.saveSettings();
					})
				);
		}

		// ---- Appearance / feedback ----
		new Setting(containerEl).setName("Feedback").setHeading();
		new Setting(containerEl)
			.setName("Completion chime")
			.setDesc("Play a short sound when you mark a task complete.")
			.addToggle((t) =>
				t.setValue(this.plugin.settings.completionSound).onChange(async (on) => {
					this.plugin.settings.completionSound = on;
					await this.plugin.saveSettings();
				})
			);

		new Setting(containerEl)
			.setName("Sync note images to Microsoft")
			.setDesc(
				"Mirror images embedded in task notes as Microsoft attachments (under 3 MB each) " +
					"so they roam with your account and come back on a fresh install. Removing an " +
					"image from a note deletes its attachment too."
			)
			.addToggle((t) =>
				t.setValue(this.plugin.settings.syncImages).onChange(async (on) => {
					this.plugin.settings.syncImages = on;
					await this.plugin.saveSettings();
				})
			);

		// ---- Reporting ----
		new Setting(containerEl).setName("Reporting").setHeading();
		new Setting(containerEl)
			.setName("Record an event log for reporting")
			.setDesc("Appends point-in-time snapshots each sync so time-based metrics can accrue.")
			.addToggle((t) =>
				t.setValue(this.plugin.settings.reportEventLogEnabled).onChange(async (on) => {
					this.plugin.settings.reportEventLogEnabled = on;
					await this.plugin.saveSettings();
				})
			);
	}
}
