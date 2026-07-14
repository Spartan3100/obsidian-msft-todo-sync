import * as fs from "fs";
import * as path from "path";
import { pluginDataDir } from "../auth/secureStore";
import { TodoTask } from "../graph/types";

/**
 * Sync state (spec §7). Persisted as JSON in the out-of-vault plugin data dir
 * so delta tokens survive restarts (spec §17) and don't collide across devices
 * via cloud sync.
 *
 * Per task: the last-known Graph task plus the fields needed for a three-way
 * compare — localHash (signature of the last-written local line) and
 * lastSyncedDue. eventId links a calendar event (Phase 9).
 */

export interface TaskRow {
	ms: TodoTask;
	/** Signature of the canonical local line as last written (edit detection). */
	localHash: string;
	lastSyncedDue: string | null;
	eventId?: string;
	/** Signature of the task fields last mirrored to the calendar event. */
	eventSig?: string;
	/** If set, this task lives in a promoted note at this path — not the managed
	 *  note. Excluded from managed-note rendering/reconcile (spec §10). */
	homePath?: string;
	/** Path to the task's rich per-task note (images/formatting live there). */
	notePath?: string;
	/** Hash of the note's plain-text last pushed to the MS body (change detect). */
	noteHash?: string;
	/** Hash of the note's embedded-image set, so images are only re-examined when
	 *  they change (not on every sync). */
	imageHash?: string;
	/** Filenames of note images already uploaded as MS attachments (dedup). */
	attachmentNames?: string[];
}

export interface ListState {
	deltaLink: string | null;
	listName?: string;
	/** Whether the To Do list is shared (proxy for "assigned to me"). */
	shared?: boolean;
	/** First-run preview confirmed for this list. */
	initialized: boolean;
	/** msid -> row. */
	rows: Record<string, TaskRow>;
}

interface SyncStateData {
	version: number;
	lists: Record<string, ListState>;
}

const CURRENT_VERSION = 2;

export class StateStore {
	private file: string;
	private data: SyncStateData;

	constructor(vaultBasePath: string) {
		this.file = path.join(pluginDataDir(vaultBasePath), "state.json");
		this.data = this.read();
	}

	private read(): SyncStateData {
		try {
			if (fs.existsSync(this.file)) {
				const parsed = JSON.parse(fs.readFileSync(this.file, "utf8")) as SyncStateData;
				// Older shapes (v1 used `tasks` maps) are dropped; a full delta
				// resync repopulates cleanly.
				if (parsed && parsed.version === CURRENT_VERSION && parsed.lists) {
					return parsed;
				}
			}
		} catch (e) {
			console.error("[msft-todo-sync] could not read sync state:", (e as Error).message);
		}
		return { version: CURRENT_VERSION, lists: {} };
	}

	save(): void {
		try {
			fs.mkdirSync(path.dirname(this.file), { recursive: true });
			fs.writeFileSync(this.file, JSON.stringify(this.data), { mode: 0o600 });
		} catch (e) {
			console.error("[msft-todo-sync] could not save sync state:", (e as Error).message);
		}
	}

	getList(listId: string): ListState {
		let ls = this.data.lists[listId];
		if (!ls) {
			ls = { deltaLink: null, initialized: false, rows: {} };
			this.data.lists[listId] = ls;
		}
		return ls;
	}

	resetList(listId: string): ListState {
		const prev = this.data.lists[listId];
		const ls: ListState = {
			deltaLink: null,
			initialized: prev?.initialized ?? false,
			listName: prev?.listName,
			rows: {},
		};
		this.data.lists[listId] = ls;
		return ls;
	}

	forgetListsNotIn(listIds: Set<string>): void {
		for (const id of Object.keys(this.data.lists)) {
			if (!listIds.has(id)) delete this.data.lists[id];
		}
	}

	dropList(listId: string): void {
		delete this.data.lists[listId];
	}

	// ---- read accessors (used by the To Do view) ---------------------------

	listSummaries(): { id: string; name: string }[] {
		return Object.entries(this.data.lists)
			.map(([id, ls]) => ({ id, name: ls.listName ?? id }))
			.sort((a, b) => a.name.localeCompare(b.name));
	}

	tasksFor(listId: string): TodoTask[] {
		return Object.values(this.data.lists[listId]?.rows ?? {}).map((r) => r.ms);
	}

	isShared(listId: string): boolean {
		return !!this.data.lists[listId]?.shared;
	}

	listIds(): string[] {
		return Object.keys(this.data.lists);
	}

	allTasks(): { task: TodoTask; listId: string; listName: string }[] {
		const out: { task: TodoTask; listId: string; listName: string }[] = [];
		for (const [id, ls] of Object.entries(this.data.lists)) {
			for (const row of Object.values(ls.rows)) {
				out.push({ task: row.ms, listId: id, listName: ls.listName ?? id });
			}
		}
		return out;
	}

	findRow(listId: string, msid: string): TaskRow | undefined {
		return this.data.lists[listId]?.rows[msid];
	}

	hasData(): boolean {
		return Object.keys(this.data.lists).length > 0;
	}
}
