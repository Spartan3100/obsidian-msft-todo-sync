import { GraphClient } from "../graph/client";
import { MsftTodoSettings } from "../settings";

/** Open-extension name holding the roamed plugin settings blob. */
const SETTINGS_EXT = "com.libertytech.obsidianTodoSync.settings";

/** Shape of the extension we store: the settings JSON plus a compare timestamp. */
interface RemoteSettingsExt {
	blob?: string;
	updatedAt?: string;
}

/**
 * Roams the plugin's settings through the user's Microsoft account, so that
 * signing in on a fresh Obsidian install rehydrates all preferences — Microsoft
 * is the source of truth, not the local vault's data.json.
 *
 * Stored as an open extension on the user's default To Do list (which always
 * exists and can't be deleted). Credentials are NOT settings — they live in the
 * encrypted out-of-vault store and never touch Graph. Reconciliation is
 * last-writer-wins on `settingsUpdatedAt`.
 */
export class SettingsSync {
	private listId: string | null = null;
	private pushTimer: number | null = null;

	constructor(
		private graph: GraphClient,
		private getSettings: () => MsftTodoSettings,
		private applyRemote: (remote: Partial<MsftTodoSettings>) => Promise<void>
	) {}

	private async targetList(): Promise<string | null> {
		if (this.listId) return this.listId;
		this.listId = await this.graph.getDefaultListId();
		return this.listId;
	}

	/**
	 * Pull the roamed settings and adopt them when the remote copy is strictly
	 * newer than the local one. Returns true if local settings were replaced.
	 */
	async pull(): Promise<boolean> {
		const listId = await this.targetList();
		if (!listId) return false;
		const remote = await this.graph.getListExtension<RemoteSettingsExt>(listId, SETTINGS_EXT);
		if (!remote?.blob) return false;

		const localAt = this.getSettings().settingsUpdatedAt ?? "";
		const remoteAt = remote.updatedAt ?? "";
		if (remoteAt <= localAt) return false; // local same or newer — keep local

		let parsed: Partial<MsftTodoSettings>;
		try {
			parsed = JSON.parse(remote.blob) as Partial<MsftTodoSettings>;
		} catch {
			return false; // corrupt blob — ignore rather than clobber local
		}
		await this.applyRemote(parsed);
		return true;
	}

	/** Push the current settings to the account (debounced ~1.5s to coalesce edits). */
	push(): void {
		if (this.pushTimer) window.clearTimeout(this.pushTimer);
		this.pushTimer = window.setTimeout(() => void this.flush(), 1500);
	}

	/** Write current settings immediately (best-effort). */
	async flush(): Promise<void> {
		if (this.pushTimer) {
			window.clearTimeout(this.pushTimer);
			this.pushTimer = null;
		}
		try {
			const listId = await this.targetList();
			if (!listId) return;
			const s = this.getSettings();
			// Only roam once there's a real local edit timestamp. Pushing a blob
			// stamped with "now" when nothing was edited locally could overwrite a
			// newer device's settings on its next pull (last-writer-wins).
			if (!s.settingsUpdatedAt) return;
			await this.graph.saveListExtension(listId, SETTINGS_EXT, {
				blob: JSON.stringify(s),
				updatedAt: s.settingsUpdatedAt,
			});
		} catch (e) {
			console.error("[msft-todo-sync] settings roam push failed:", (e as Error).message);
		}
	}
}
