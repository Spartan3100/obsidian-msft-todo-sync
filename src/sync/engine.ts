import { App, Editor, TFile, TFolder, normalizePath } from "obsidian";
import { GraphClient, GraphError, INLINE_ATTACHMENT_MAX } from "../graph/client";
import {
	ChecklistItem,
	DateTimeTimeZone,
	Importance,
	PatternedRecurrence,
	TaskFileAttachment,
	TodoTask,
	TodoTaskList,
} from "../graph/types";
import {
	buildTag,
	dateToGraph,
	graphDateOnly,
	parseTaskLine,
	ParsedTaskLine,
	parsedToGraph,
	renderListNote,
	renderTaskInline,
	sanitizeFileName,
	shortKey,
	signatureFromParsed,
	signatureFromTask,
} from "../parser/tasks";
import { ListState, StateStore, TaskRow } from "./state";
import { MsftTodoSettings } from "../settings";
import { ConflictEntry, logConflicts } from "./conflicts";
import { CalendarManager } from "../calendar/events";

export interface SyncResult {
	listsSynced: number;
	tasksWritten: number;
	created: number;
	conflicts: number;
	/** Number of actual mutations this cycle (0 => nothing changed). */
	changed: number;
}

/**
 * Two-way sync engine (spec §7). Delta from MS tells us exactly which tasks
 * changed server-side; local edits are detected by comparing each line's
 * signature to the stored localHash (three-way compare). Deletions follow the
 * safe rules: server deletions win locally; local line removal only un-tracks
 * unless mirrorDeletions is on.
 */
export class SyncEngine {
	/** Set by main once the user's identity is known (Phase 9). */
	calendar?: CalendarManager;

	/** Invoked as each list finishes so the UI can show a progress bar. */
	onProgress?: (p: { current: number; total: number; label: string }) => void;

	constructor(
		private app: App,
		private graph: GraphClient,
		private state: StateStore,
		private getSettings: () => MsftTodoSettings
	) {}

	// ---- scope --------------------------------------------------------------

	private scope(all: TodoTaskList[]): TodoTaskList[] {
		const s = this.getSettings();
		if (s.syncMode === "selected") {
			const sel = new Set(s.selectedListIds);
			return all.filter((l) => sel.has(l.id));
		}
		return all;
	}

	// ---- main loop ----------------------------------------------------------

	async syncNow(interactive = true): Promise<SyncResult> {
		const allLists = await this.graph.listTaskLists();
		// Only prune state to the fetched lists when we actually got some back; an
		// empty result is almost always a transient API hiccup, and pruning would
		// drop delta tokens + rows and force a full (duplicate-prone) resync.
		if (allLists.length > 0) {
			this.state.forgetListsNotIn(new Set(allLists.map((l) => l.id)));
		}
		const lists = this.scope(allLists);
		const noteIndex = await this.managedNoteIndex();

		let created = 0;
		let changedTotal = 0;
		const conflicts: ConflictEntry[] = [];

		// Set real display names up front so the view/rail never shows raw IDs,
		// even before a list's tasks finish pulling.
		for (const list of lists) {
			const ls = this.state.getList(list.id);
			ls.listName = list.displayName;
			ls.shared = !!list.isShared;
		}

		let tasksWritten = 0;
		let i = 0;
		for (const list of lists) {
			i++;
			this.onProgress?.({ current: i - 1, total: lists.length, label: list.displayName });
			try {
				const r = await this.reconcileList(list, noteIndex.get(list.id) ?? null, conflicts);
				created += r.created;
				changedTotal += r.changed;
				tasksWritten += Object.keys(this.state.getList(list.id).rows).length;
			} catch (e) {
				// One list failing (e.g. a transient Graph error) must not abort the
				// whole sync — later lists and the final save/conflict-log still run.
				console.error(`[msft-todo-sync] reconcile failed for "${list.displayName}":`, (e as Error).message);
			}
			// Persist + refresh incrementally so a many-list account fills in
			// progressively instead of appearing empty until the very end.
			this.state.save();
			this.onProgress?.({ current: i, total: lists.length, label: list.displayName });
		}

		// Promoted (opt-in) notes: frontmatter directive.
		try {
			await this.syncPromotedNotes();
		} catch (e) {
			console.error("[msft-todo-sync] promoted-note pass failed:", (e as Error).message);
		}

		// Push edited per-task rich notes into the MS body.
		try {
			await this.syncTaskNotes();
		} catch (e) {
			console.error("[msft-todo-sync] task-note pass failed:", (e as Error).message);
		}

		this.state.save();
		if (conflicts.length > 0) await logConflicts(this.app, conflicts);

		return {
			listsSynced: lists.length,
			tasksWritten,
			created,
			conflicts: conflicts.length,
			changed: changedTotal,
		};
	}

	// ---- per-list reconcile -------------------------------------------------

	private async reconcileList(
		list: TodoTaskList,
		file: TFile | null,
		conflicts: ConflictEntry[]
	): Promise<{ created: number; changed: number }> {
		let ls = this.state.getList(list.id);
		ls.listName = list.displayName;
		ls.initialized = true;

		// 1. delta pull (410 -> full resync)
		let delta;
		try {
			delta = await this.graph.getTasksDelta(list.id, ls.deltaLink ?? undefined);
		} catch (e) {
			if (e instanceof GraphError && e.status === 410) {
				ls = this.state.resetList(list.id);
				ls.listName = list.displayName;
				ls.initialized = true;
				delta = await this.graph.getTasksDelta(list.id);
			} else {
				throw e;
			}
		}

		const upserts = new Map<string, TodoTask>();
		const removed = new Set<string>();
		for (const t of delta.tasks) {
			if (t["@removed"]) removed.add(t.id);
			else upserts.set(t.id, t);
		}

		// 2. parse local note (resolve compact keys back to msids). Include the
		//    freshly-pulled tasks, not just existing rows — after a 410/full
		//    resync `ls.rows` is empty, and without this every stamped line would
		//    fail to resolve and be re-created as a duplicate MS task.
		const keyToMsid = new Map<string, string>();
		for (const id of Object.keys(ls.rows)) keyToMsid.set(shortKey(id), id);
		for (const id of upserts.keys()) keyToMsid.set(shortKey(id), id);

		const localByMsid = new Map<string, ParsedTaskLine>();
		const newLines: ParsedTaskLine[] = [];
		let fileMtime = 0;
		if (file) {
			const content = await this.app.vault.read(file);
			fileMtime = file.stat.mtime;
			for (const line of content.split(/\r?\n/)) {
				const p = parseTaskLine(line);
				if (!p) continue;
				const id = p.msid ?? (p.key ? keyToMsid.get(p.key) : undefined);
				if (id) localByMsid.set(id, p);
				else if (p.title) newLines.push(p);
			}
		}

		// 3. reconcile every known id
		const ids = new Set<string>([
			...Object.keys(ls.rows),
			...localByMsid.keys(),
			...upserts.keys(),
			...removed,
		]);

		const changed = new Set<string>(); // rows that need calendar post-processing
		const localOrigin = new Set<string>(); // rows created/edited in Obsidian this cycle
		let deletions = 0;

		for (const id of ids) {
			const row = ls.rows[id];
			const local = localByMsid.get(id);
			const ms = upserts.get(id);

			if (removed.has(id)) {
				if (ls.rows[id]) deletions++;
				if (row?.eventId && this.calendar) await this.calendar.deleteFor(row);
				delete ls.rows[id]; // server authoritative for existence
				continue;
			}
			// Promoted tasks live in their own note — keep their MS snapshot
			// fresh here, but leave reconcile/rendering to the promoted-note pass.
			if (row?.homePath) {
				if (ms) row.ms = ms;
				continue;
			}
			if (!row) {
				if (ms) {
					ls.rows[id] = this.rowFor(ms); // new from MS
					changed.add(id);
				}
				continue;
			}
			if (!local) {
				// Tracked, but no local line resolved to this id. Only treat that
				// as a deletion when we actually read the note this cycle. If
				// `file` is null (note not found — commonly just a cold metadata
				// cache right after startup, or a moved/renamed note) we must NOT
				// untrack or server-delete: that would wipe every task in the list.
				// Keep the row; writeNoteFromRows recreates the note from state.
				if (!file) continue;
				if (this.getSettings().mirrorDeletions) {
					try {
						await this.graph.deleteTask(list.id, id);
					} catch (e) {
						console.error("[msft-todo-sync] mirror delete failed:", (e as Error).message);
					}
				}
				if (row.eventId && this.calendar) await this.calendar.deleteFor(row);
				delete ls.rows[id];
				deletions++;
				continue;
			}

			const localChanged = signatureFromParsed(local) !== row.localHash;

			// Narrow on `ms` truthiness (not a separate boolean) so TypeScript
			// knows it's defined in the branches that use it — no non-null `!`.
			if (ms && !localChanged) {
				row.ms = ms;
				changed.add(id);
			} else if (localChanged && !ms) {
				row.ms = await this.pushLocal(list.id, id, local, row.ms);
				changed.add(id);
				localOrigin.add(id);
			} else if (localChanged && ms) {
				if (this.decideWinner(fileMtime, ms) === "obsidian") {
					row.ms = await this.pushLocal(list.id, id, local, row.ms);
					localOrigin.add(id);
					conflicts.push({
						taskTitle: local.title,
						listName: list.displayName,
						winner: "Obsidian",
						losingSummary: summarizeMs(ms),
					});
				} else {
					conflicts.push({
						taskTitle: ms.title ?? local.title,
						listName: list.displayName,
						winner: "Microsoft",
						losingSummary: summarizeParsed(local),
					});
					row.ms = ms;
				}
				changed.add(id);
			}
		}

		// 4. create brand-new local lines in MS
		let created = 0;
		for (const p of newLines) {
			try {
				const t = await this.graph.createTask(list.id, parsedToGraph(p));
				ls.rows[t.id] = this.rowFor(t);
				changed.add(t.id);
				localOrigin.add(t.id);
				created++;
			} catch (e) {
				console.error("[msft-todo-sync] create task failed:", (e as Error).message);
			}
		}

		if (delta.deltaLink) ls.deltaLink = delta.deltaLink;

		// 5. post-process only rows that changed this cycle. Auto-reminders are
		//    applied ONLY to tasks created/edited in Obsidian — not to every task
		//    imported from Microsoft (which would PATCH the whole account on the
		//    first sync and make it crawl).
		for (const id of changed) {
			const row = ls.rows[id];
			if (row) await this.postProcess(list.id, row, localOrigin.has(id));
		}

		// 6. rewrite note canonically
		await this.writeNoteFromRows(list, ls, file);
		return { created, changed: changed.size + deletions };
	}

	/** Free To Do reminder on due tasks + calendar event mirroring (spec §11). */
	private async postProcess(listId: string, row: TaskRow, applyReminder: boolean): Promise<void> {
		if (
			applyReminder &&
			this.getSettings().setTodoReminderOnDue &&
			row.ms.status !== "completed" &&
			!row.ms.isReminderOn
		) {
			const due = graphDateOnly(row.ms.dueDateTime);
			if (due) {
				// 9 AM in the user's local zone, not UTC — otherwise the reminder
				// fires at the wrong local hour for anyone not on UTC.
				const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
				try {
					row.ms = await this.graph.updateTask(listId, row.ms.id, {
						isReminderOn: true,
						reminderDateTime: { dateTime: `${due}T09:00:00`, timeZone: tz },
					});
				} catch (e) {
					console.error("[msft-todo-sync] set reminder failed:", (e as Error).message);
				}
			}
		}
		if (this.calendar) {
			try {
				await this.calendar.reconcileRow(row);
			} catch (e) {
				console.error("[msft-todo-sync] calendar sync failed:", (e as Error).message);
			}
		}
	}

	private async pushLocal(
		listId: string,
		msid: string,
		local: ParsedTaskLine,
		prev: TodoTask
	): Promise<TodoTask> {
		try {
			return await this.graph.updateTask(listId, msid, parsedToGraph(local));
		} catch (e) {
			console.error("[msft-todo-sync] push local edit failed:", (e as Error).message);
			return prev;
		}
	}

	private decideWinner(fileMtime: number, ms: TodoTask): "obsidian" | "ms" {
		const tb = this.getSettings().conflictTiebreak;
		if (tb === "ms") return "ms";
		if (tb === "obsidian") return "obsidian";
		const msTime = ms.lastModifiedDateTime ? Date.parse(ms.lastModifiedDateTime) : 0;
		return fileMtime > msTime ? "obsidian" : "ms";
	}

	// ---- Phase 5: checklist promotion --------------------------------------

	/** Find a list by (case-insensitive) name, creating it if missing. */
	async resolveOrCreateList(name: string): Promise<string> {
		const lists = await this.graph.listTaskLists();
		const found = lists.find((l) => l.displayName.toLowerCase() === name.toLowerCase());
		if (found) return found.id;
		const created = await this.graph.createList(name);
		return created.id;
	}

	/**
	 * "Send to Microsoft To Do": for each checkbox line in [from,to] without an
	 * msid, create a task in the target list and stamp the id comment in place.
	 */
	async promoteEditorLines(
		editor: Editor,
		filePath: string,
		listName: string,
		from: number,
		to: number
	): Promise<number> {
		const listId = await this.resolveOrCreateList(listName);
		const ls = this.state.getList(listId);
		ls.listName = listName;
		ls.initialized = true;

		let count = 0;
		for (let i = from; i <= to; i++) {
			const line = editor.getLine(i);
			const p = parseTaskLine(line);
			if (!p || p.msid) continue;
			const t = await this.graph.createTask(listId, parsedToGraph(p));
			ls.rows[t.id] = {
				ms: t,
				localHash: signatureFromParsed(p),
				lastSyncedDue: graphDateOnly(t.dueDateTime),
				homePath: filePath,
			};
			editor.setLine(i, `${line} ${buildTag(t.id)}`);
			count++;
		}
		this.state.save();
		return count;
	}

	/** Scan notes carrying `msft-todo-list:` frontmatter and reconcile in place. */
	private async syncPromotedNotes(): Promise<void> {
		for (const file of this.app.vault.getMarkdownFiles()) {
			const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
			const listName = fm?.["msft-todo-list"];
			if (typeof listName !== "string" || !listName.trim()) continue;
			try {
				await this.reconcilePromotedNote(file, listName.trim());
			} catch (e) {
				console.error(`[msft-todo-sync] promoted note ${file.path} failed:`, (e as Error).message);
			}
		}
	}

	private async reconcilePromotedNote(file: TFile, listName: string): Promise<void> {
		const listId = await this.resolveOrCreateList(listName);
		const ls = this.state.getList(listId);
		ls.listName = listName;
		ls.initialized = true;

		const keyToMsid = new Map<string, string>();
		for (const id of Object.keys(ls.rows)) keyToMsid.set(shortKey(id), id);

		const content = await this.app.vault.read(file);
		const lines = content.split(/\r?\n/);
		let changed = false;

		for (let i = 0; i < lines.length; i++) {
			const p = parseTaskLine(lines[i]);
			if (!p) continue;

			const id = p.msid ?? (p.key ? keyToMsid.get(p.key) : undefined);

			if (!id) {
				if (p.key) continue; // stamped but unknown key — skip (avoid duplicate)
				// new checkbox -> create in MS, stamp compact tag in place
				const t = await this.graph.createTask(listId, parsedToGraph(p));
				ls.rows[t.id] = {
					ms: t,
					localHash: signatureFromParsed(p),
					lastSyncedDue: graphDateOnly(t.dueDateTime),
					homePath: file.path,
				};
				lines[i] = `${lines[i]} ${buildTag(t.id)}`;
				changed = true;
				continue;
			}

			const row = ls.rows[id];
			if (!row) continue;
			row.homePath = file.path;

			const localChanged = signatureFromParsed(p) !== row.localHash;
			if (localChanged) {
				row.ms = await this.pushLocal(listId, id, p, row.ms);
				row.localHash = signatureFromParsed(p);
			} else if (signatureFromTask(row.ms) !== row.localHash) {
				// MS-side change -> update this line in place, preserving indent
				lines[i] = renderTaskInline(row.ms, listId, p.indent);
				row.localHash = signatureFromTask(row.ms);
				changed = true;
			}
		}

		if (changed) await this.app.vault.modify(file, lines.join("\n"));
	}

	private rowFor(t: TodoTask): TaskRow {
		return {
			ms: t,
			localHash: signatureFromTask(t),
			lastSyncedDue: graphDateOnly(t.dueDateTime),
		};
	}

	// ---- direct ops used by the To Do view ---------------------------------

	async createTask(
		listId: string,
		title: string,
		opts?: {
			due?: string;
			importance?: Importance;
			recurrence?: PatternedRecurrence;
			reminder?: DateTimeTimeZone;
		}
	): Promise<void> {
		const body: Partial<TodoTask> = { title, status: "notStarted" };
		if (opts?.due) body.dueDateTime = dateToGraph(opts.due);
		if (opts?.importance) body.importance = opts.importance;
		if (opts?.recurrence) body.recurrence = opts.recurrence;
		if (opts?.reminder) {
			body.isReminderOn = true;
			body.reminderDateTime = opts.reminder;
		}
		const t = await this.graph.createTask(listId, body);
		const ls = this.state.getList(listId);
		ls.rows[t.id] = this.rowFor(t);
		this.state.save();
		await this.rewriteById(listId);
	}

	async setCompleted(listId: string, msid: string, done: boolean): Promise<void> {
		const row = this.state.findRow(listId, msid);
		const wasRecurring = !!row?.ms.recurrence;
		const body: Partial<TodoTask> = done
			? { status: "completed" }
			: { status: "notStarted", completedDateTime: null as unknown as undefined };
		const t = await this.graph.updateTask(listId, msid, body);
		if (row) {
			row.ms = t;
			if (this.calendar) await this.calendar.reconcileRow(row);
		}
		// Completing a recurring task makes Microsoft spawn the next occurrence.
		// Pull the list's delta right away so the new instance appears (and no
		// stale copy lingers) instead of waiting for the next poll.
		if (done && wasRecurring) {
			await this.pullListQuick(listId);
		}
		this.state.save();
		await this.rewriteById(listId);
	}

	/** Lightweight delta pull for one list (no local-edit reconcile). */
	private async pullListQuick(listId: string): Promise<void> {
		const ls = this.state.getList(listId);
		try {
			const delta = await this.graph.getTasksDelta(listId, ls.deltaLink ?? undefined);
			for (const t of delta.tasks) {
				if (t["@removed"]) delete ls.rows[t.id];
				else if (ls.rows[t.id]) ls.rows[t.id].ms = t;
				else ls.rows[t.id] = this.rowFor(t);
			}
			if (delta.deltaLink) ls.deltaLink = delta.deltaLink;
		} catch (e) {
			console.error("[msft-todo-sync] quick pull failed:", (e as Error).message);
		}
	}

	async patchTask(listId: string, msid: string, patch: Partial<TodoTask>): Promise<void> {
		const t = await this.graph.updateTask(listId, msid, patch);
		const row = this.state.findRow(listId, msid);
		if (row) {
			row.ms = t;
			if (this.calendar) await this.calendar.reconcileRow(row);
		}
		this.state.save();
		await this.rewriteById(listId);
	}

	async deleteTask(listId: string, msid: string): Promise<void> {
		const row = this.state.findRow(listId, msid);
		if (row?.eventId && this.calendar) await this.calendar.deleteFor(row);
		await this.graph.deleteTask(listId, msid);
		const ls = this.state.getList(listId);
		delete ls.rows[msid];
		this.state.save();
		await this.rewriteById(listId);
	}

	// ---- per-task rich notes -----------------------------------------------

	/**
	 * Ensure a rich per-task note exists (seeded from the MS body) and return its
	 * path. The note is a normal Markdown file, so it supports pasted images and
	 * full formatting in Obsidian; its plain text is pushed to the MS body on sync.
	 */
	async ensureTaskNote(listId: string, msid: string, title: string): Promise<string> {
		const row = this.state.findRow(listId, msid);
		const folder = normalizePath(`${this.getSettings().managedFolder || "MSFT To Do"}/Notes`);
		const fname = `${sanitizeFileName(title)} (${shortKey(msid)}).md`;
		const path = normalizePath(`${folder}/${fname}`);

		const existing = row?.notePath
			? this.app.vault.getAbstractFileByPath(row.notePath)
			: this.app.vault.getAbstractFileByPath(path);
		if (existing instanceof TFile) {
			if (row) row.notePath = existing.path;
			return existing.path;
		}

		await this.ensureFolder(folder);
		const bodyText = (row?.ms.body?.content ?? "").trim();

		// Rehydrate: pull any Microsoft-owned attachments back into the vault and
		// embed them, so a fresh install rebuilds the note's images from the account.
		let embeds = "";
		const attachmentNames: string[] = [];
		if (this.getSettings().syncImages) {
			const mediaDir = normalizePath(`${folder}/attachments`);
			const links = await this.downloadTaskImages(listId, msid, mediaDir);
			for (const name of links) {
				embeds += `\n![[${name}]]\n`;
				attachmentNames.push(name);
			}
		}

		const content =
			`---\nmsft-todo-note-for: ${msid}\n---\n\n# ${title}\n\n` +
			(bodyText ? `${bodyText}\n` : "") +
			embeds;
		await this.app.vault.create(path, content);
		if (row) {
			row.notePath = path;
			row.noteHash = hashText(extractNoteText(content));
			if (attachmentNames.length) {
				row.attachmentNames = attachmentNames;
				row.imageHash = hashText(attachmentNames.slice().sort().join("|"));
			}
			this.state.save();
		}
		return path;
	}

	/** Download a task's image attachments into `mediaDir`; returns their filenames. */
	private async downloadTaskImages(
		listId: string,
		msid: string,
		mediaDir: string
	): Promise<string[]> {
		const names: string[] = [];
		let attachments: TaskFileAttachment[];
		try {
			attachments = await this.graph.listTaskAttachments(listId, msid);
		} catch {
			return names; // no attachments or transient error — nothing to rehydrate
		}
		const images = attachments.filter((a) => isImageExt(extOf(a.name)));
		if (!images.length) return names;

		await this.ensureFolder(mediaDir);
		for (const a of images) {
			const dest = normalizePath(`${mediaDir}/${a.name}`);
			if (this.app.vault.getAbstractFileByPath(dest)) {
				names.push(a.name); // already present locally
				continue;
			}
			try {
				const full = await this.graph.getTaskAttachment(listId, msid, a.id);
				if (!full.contentBytes) continue;
				const buf = Buffer.from(full.contentBytes, "base64");
				const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
				await this.app.vault.createBinary(dest, ab);
				names.push(a.name);
			} catch (e) {
				console.error(
					`[msft-todo-sync] download attachment "${a.name}" failed:`,
					(e as Error).message
				);
			}
		}
		return names;
	}

	/** Push changed per-task note text into the MS task body, and (if enabled)
	 *  mirror embedded images to Microsoft as task attachments. */
	private async syncTaskNotes(): Promise<void> {
		for (const listId of this.state.listIds()) {
			const ls = this.state.getList(listId);
			for (const [msid, row] of Object.entries(ls.rows)) {
				if (!row.notePath) continue;
				const file = this.app.vault.getAbstractFileByPath(row.notePath);
				if (!(file instanceof TFile)) {
					row.notePath = undefined;
					continue;
				}
				const content = await this.app.vault.read(file);

				// Text -> MS body (only when the plain text actually changed).
				const text = extractNoteText(content);
				const h = hashText(text);
				if (h !== row.noteHash) {
					try {
						row.ms = await this.graph.updateTask(listId, msid, {
							body: { content: text, contentType: "text" },
						});
						row.noteHash = h;
					} catch (e) {
						console.error("[msft-todo-sync] push note body failed:", (e as Error).message);
					}
				}

				// Images -> MS attachments (only when the image set changed).
				if (this.getSettings().syncImages) {
					await this.syncNoteImages(listId, msid, row, content, file);
				}
			}
		}
	}

	/** Mirror a note's embedded images to the task's attachments: upload newly
	 *  added ones, and delete ones we previously uploaded that the note no longer
	 *  references. Cheap on no-op: skips unless the image set changed. */
	private async syncNoteImages(
		listId: string,
		msid: string,
		row: TaskRow,
		content: string,
		noteFile: TFile
	): Promise<void> {
		const images = this.resolveNoteImages(content, noteFile.path);
		const currentNames = images.map((f) => f.name);
		const setHash = hashText(currentNames.slice().sort().join("|"));
		if (setHash === row.imageHash) return; // unchanged — nothing to do

		// Look up current server attachments (name -> attachment) for dedup + deletes.
		const serverByName = new Map<string, TaskFileAttachment>();
		try {
			for (const a of await this.graph.listTaskAttachments(listId, msid)) {
				serverByName.set(a.name, a);
			}
		} catch {
			/* transient — proceed with local knowledge only */
		}

		// Upload images the server doesn't already have.
		for (const f of images) {
			if (serverByName.has(f.name)) continue;
			if (f.stat.size >= INLINE_ATTACHMENT_MAX) {
				console.warn(
					`[msft-todo-sync] skipping "${f.name}" (${Math.round(f.stat.size / 1e6)}MB): ` +
						"over the 3MB inline attachment limit."
				);
				continue;
			}
			try {
				const bytes = await this.app.vault.readBinary(f);
				const b64 = Buffer.from(bytes).toString("base64");
				await this.graph.createTaskAttachment(listId, msid, f.name, imageMime(f.extension), b64);
			} catch (e) {
				console.error(`[msft-todo-sync] attach "${f.name}" failed:`, (e as Error).message);
			}
		}

		// Prune: delete attachments we previously uploaded for this note that are
		// no longer referenced. Only touches names WE tracked, so images added
		// directly in the To Do app are left alone.
		const nowReferenced = new Set(currentNames);
		for (const name of row.attachmentNames ?? []) {
			if (nowReferenced.has(name)) continue;
			const att = serverByName.get(name);
			if (!att) continue;
			try {
				await this.graph.deleteTaskAttachment(listId, msid, att.id);
			} catch (e) {
				console.error(
					`[msft-todo-sync] delete attachment "${name}" failed:`,
					(e as Error).message
				);
			}
		}

		// Track exactly the images the note currently references.
		row.attachmentNames = currentNames;
		row.imageHash = setHash;
	}

	/** Resolve a note's embedded image references to vault files (deduped). */
	private resolveNoteImages(content: string, notePath: string): TFile[] {
		const seen = new Set<string>();
		const out: TFile[] = [];
		for (const target of noteImageRefs(content)) {
			const dest = this.app.metadataCache.getFirstLinkpathDest(target, notePath);
			const file =
				dest ??
				this.app.vault.getAbstractFileByPath(normalizePath(decodeURIComponent(target)));
			if (file instanceof TFile && isImageExt(file.extension) && !seen.has(file.path)) {
				seen.add(file.path);
				out.push(file);
			}
		}
		return out;
	}

	// ---- subtasks (checklist items) ----------------------------------------

	getSubtasks(listId: string, msid: string): Promise<ChecklistItem[]> {
		return this.graph.listChecklistItems(listId, msid);
	}

	async addSubtask(listId: string, msid: string, name: string): Promise<void> {
		await this.graph.createChecklistItem(listId, msid, name);
	}

	async toggleSubtask(
		listId: string,
		msid: string,
		itemId: string,
		checked: boolean
	): Promise<void> {
		await this.graph.updateChecklistItem(listId, msid, itemId, { isChecked: checked });
	}

	async deleteSubtask(listId: string, msid: string, itemId: string): Promise<void> {
		await this.graph.deleteChecklistItem(listId, msid, itemId);
	}

	/**
	 * Rebuild everything from Microsoft: drop local sync state (delta tokens +
	 * snapshots) and re-pull every list from scratch. Clears any stale duplicate
	 * rows left by older buggy syncs. Managed notes are rewritten canonically.
	 */
	async rebuildFromMicrosoft(): Promise<SyncResult> {
		for (const l of await this.graph.listTaskLists()) this.state.resetList(l.id);
		this.state.save();
		return this.syncNow(false);
	}

	/**
	 * Bulk reschedule (spec §13): shift due date, and the task reminder time (if
	 * set) along with it, so nothing drifts. Returns the count moved.
	 */
	async rescheduleTasks(
		items: { listId: string; msid: string }[],
		date: string
	): Promise<number> {
		const touched = new Set<string>();
		let n = 0;
		for (const { listId, msid } of items) {
			const row = this.state.findRow(listId, msid);
			if (!row) continue;
			const patch: Partial<TodoTask> = { dueDateTime: dateToGraph(date) };
			const rem = row.ms.reminderDateTime;
			if (rem?.dateTime) {
				const time = rem.dateTime.split("T")[1] ?? "09:00:00.0000000";
				patch.reminderDateTime = { dateTime: `${date}T${time}`, timeZone: rem.timeZone || "UTC" };
				patch.isReminderOn = true;
			}
			try {
				row.ms = await this.graph.updateTask(listId, msid, patch);
				if (this.calendar) await this.calendar.reconcileRow(row);
				touched.add(listId);
				n++;
			} catch (e) {
				console.error("[msft-todo-sync] reschedule failed:", (e as Error).message);
			}
		}
		this.state.save();
		for (const lid of touched) await this.rewriteById(lid);
		return n;
	}

	private async rewriteById(listId: string): Promise<void> {
		const ls = this.state.getList(listId);
		const list: TodoTaskList = { id: listId, displayName: ls.listName ?? listId };
		await this.writeNoteFromRows(list, ls, (await this.managedNoteIndex()).get(listId) ?? null);
	}

	// ---- note IO ------------------------------------------------------------

	// ---- delete / move lists -----------------------------------------------

	/**
	 * Delete a list. Optionally move its tasks (incl. completed) to another list
	 * first. Microsoft Graph has no "move" operation, so a move = recreate the
	 * task in the target list; deleting the source list then removes the
	 * originals. Also removes the managed note and state for the list.
	 */
	async deleteList(
		listId: string,
		opts: { moveToListId?: string; includeCompleted: boolean }
	): Promise<{ moved: number }> {
		let moved = 0;
		if (opts.moveToListId && opts.moveToListId !== listId) {
			const tasks = await this.graph.listTasks(listId);
			for (const t of tasks) {
				if (!opts.includeCompleted && t.status === "completed") continue;
				try {
					await this.graph.createTask(opts.moveToListId, this.cloneTaskBody(t));
					moved++;
				} catch (e) {
					console.error("[msft-todo-sync] move task failed:", (e as Error).message);
				}
			}
		}

		await this.graph.deleteList(listId);

		const file = (await this.managedNoteIndex()).get(listId);
		if (file) {
			try {
				await this.app.fileManager.trashFile(file);
			} catch (e) {
				console.error("[msft-todo-sync] could not remove list note:", (e as Error).message);
			}
		}
		this.state.dropList(listId);
		this.state.save();
		return { moved };
	}

	/** Copy the meaningful fields of a task for recreation in another list. */
	private cloneTaskBody(t: TodoTask): Partial<TodoTask> {
		const body: Partial<TodoTask> = {
			title: t.title,
			status: t.status,
			importance: t.importance ?? "normal",
		};
		if (t.dueDateTime) body.dueDateTime = t.dueDateTime;
		if (t.body) body.body = t.body;
		if (t.status === "completed" && t.completedDateTime) body.completedDateTime = t.completedDateTime;
		if (t.isReminderOn && t.reminderDateTime) {
			body.isReminderOn = true;
			body.reminderDateTime = t.reminderDateTime;
		}
		if (t.recurrence) body.recurrence = t.recurrence;
		return body;
	}

	private async managedNoteIndex(): Promise<Map<string, TFile>> {
		const map = new Map<string, TFile>();
		const folder = normalizePath(this.getSettings().managedFolder || "MSFT To Do");
		for (const file of this.app.vault.getMarkdownFiles()) {
			if (folder && file.path !== folder && !file.path.startsWith(`${folder}/`)) continue;
			let id = this.app.metadataCache.getFileCache(file)?.frontmatter?.["msft-todo-list-id"];
			if (typeof id !== "string") {
				// Metadata cache can be cold (e.g. right after startup). Read the
				// file's frontmatter directly rather than mistake an existing note
				// for a missing one — otherwise reconcile would untrack/overwrite
				// all its tasks.
				id = await this.readListIdFromFile(file);
			}
			if (typeof id === "string") map.set(id, file);
		}
		return map;
	}

	/** Best-effort read of the `msft-todo-list-id` frontmatter value straight from
	 *  a file's text, for when the metadata cache hasn't populated yet. */
	private async readListIdFromFile(file: TFile): Promise<string | undefined> {
		try {
			const text = await this.app.vault.cachedRead(file);
			const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
			if (!fm) return undefined;
			const m = fm[1].match(/^msft-todo-list-id:\s*["']?([^"'\r\n]+)["']?\s*$/m);
			return m ? m[1].trim() : undefined;
		} catch {
			return undefined;
		}
	}

	private async writeNoteFromRows(
		list: TodoTaskList,
		ls: ListState,
		file: TFile | null
	): Promise<void> {
		// Promoted tasks render in their own note, not here.
		const tasks = Object.values(ls.rows)
			.filter((r) => !r.homePath)
			.map((r) => r.ms);
		const content = renderListNote(list.displayName, list.id, tasks);

		const folder = normalizePath(this.getSettings().managedFolder || "MSFT To Do");
		await this.ensureFolder(folder);

		const targetPath = file
			? file.path
			: normalizePath(`${folder}/${sanitizeFileName(list.displayName)}.md`);
		const existing = file ?? this.app.vault.getAbstractFileByPath(targetPath);

		if (existing instanceof TFile) {
			const current = await this.app.vault.read(existing);
			if (current !== content) await this.app.vault.modify(existing, content);
		} else {
			await this.app.vault.create(targetPath, content);
		}

		// Canonical hashes so unchanged lines aren't flagged as local edits.
		// Promoted rows keep their own hash (handled by the promoted-note pass).
		for (const row of Object.values(ls.rows)) {
			if (row.homePath) continue;
			row.localHash = signatureFromTask(row.ms);
			row.lastSyncedDue = graphDateOnly(row.ms.dueDateTime);
		}
	}

	private async ensureFolder(folder: string): Promise<void> {
		const parts = folder.split("/").filter((p) => p.length);
		let current = "";
		for (const part of parts) {
			current = current ? `${current}/${part}` : part;
			const existing = this.app.vault.getAbstractFileByPath(current);
			if (existing instanceof TFolder) continue;
			if (!existing) {
				try {
					await this.app.vault.createFolder(current);
				} catch {
					/* race / exists — ignore */
				}
			}
		}
	}
}

/** Plain-text of a per-task note for the MS body: drop frontmatter + images. */
function extractNoteText(content: string): string {
	let s = content.replace(/^---\n[\s\S]*?\n---\n?/, ""); // frontmatter
	s = s.replace(/!\[\[[^\]]*\]\]/g, ""); // ![[embed]]
	s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, ""); // ![](path)
	return s.trim();
}

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "heic"]);

function extOf(name: string): string {
	const i = name.lastIndexOf(".");
	return i >= 0 ? name.slice(i + 1).toLowerCase() : "";
}

function isImageExt(ext: string): boolean {
	return IMAGE_EXTS.has(ext.toLowerCase());
}

function imageMime(ext: string): string {
	const e = ext.toLowerCase();
	if (e === "jpg" || e === "jpeg") return "image/jpeg";
	if (e === "svg") return "image/svg+xml";
	return `image/${e}`;
}

/** Extract embedded-image link targets from a note: `![[target|alt]]` and `![](target)`. */
function noteImageRefs(content: string): string[] {
	const refs: string[] = [];
	const wiki = /!\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g;
	const md = /!\[[^\]]*\]\(([^)]+)\)/g;
	let m: RegExpExecArray | null;
	while ((m = wiki.exec(content))) refs.push(m[1].trim());
	while ((m = md.exec(content))) {
		const t = m[1].trim();
		if (!/^https?:|^data:|^app:/.test(t)) refs.push(t); // local files only
	}
	return refs;
}

function hashText(s: string): string {
	return shortKey(s);
}

function summarizeMs(t: TodoTask): string {
	const due = graphDateOnly(t.dueDateTime);
	return `Microsoft had "${t.title ?? ""}" [${t.status}${due ? `, due ${due}` : ""}]`;
}

function summarizeParsed(p: ParsedTaskLine): string {
	return `Obsidian had "${p.title}" [${p.done ? "done" : "open"}${p.due ? `, due ${p.due}` : ""}]`;
}
